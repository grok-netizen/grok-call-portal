// BOB_HUMAN_ENABLED: Bob sounds like a real person on the phone. This file holds the text side: the prompt blocks, the
// rhythm guard (rule 4), the disfluency gate (rule 2), and how a caller turn reads as unclear. The audio side
// (backchannels and fillers, rules 1 and 3) is in human-audio.ts, and the in-call memory (rule 5) in call-memory.ts.
//
// Personal and errand calls get every rule, in Bob's casual words ("personal"). Lead, client-service, and phone-tree
// calls get only the filler and the rhythm rules, in professional words ("professional"). Nothing here ever asks xAI for
// a reply: each note is a system item in the conversation, sent between turns, so none of it adds a wait.

import { keepChattingLine, type KeepChatting } from "./keep-chatting.js";

/** Which rules a call gets, and in what words. */
export type HumanRegister = "personal" | "professional";

/** At most one disfluency in this many of Bob's replies (rule 2). */
export const DISFLUENCY_EVERY = 6;
/** Bob's last this many replies starting with the same word, and the next is asked to start another way (rule 4). */
export const OPENER_RUN = 2;
/** A reply this long, or with this many sentences, is long (rule 4). */
export const LONG_REPLY_WORDS = 30;
export const LONG_REPLY_SENTENCES = 3;

/**
 * Item 3 (call 0a48344e): "Term length, 20 or 30 years?" confused Jordan. On personal and lead calls, a question is a
 * plain sentence, as a person asks it.
 */
export const PLAIN_QUESTIONS_LINE =
  '- Ask each question as a plain, full sentence, the way a person would: "How many years do you want the coverage to last, like 20 or 30?", never a form label like "Term length, 20 or 30 years?".';

/**
 * Follow-up 8c (call 1f824222: Jordan said "Sam and E's", Bob said "M and E's"): a name he is unsure of is said loosely
 * or checked, and once they correct it, it is said their way. On personal and lead calls.
 */
export const NAMES_LINE =
  '- If you\'re not sure you heard a name or a place right, don\'t say back a garbled version: refer to it loosely ("that place"), or check it casually ("Sam and E\'s? Love that spot"). Once they correct you, use their exact words, and say names exactly as they say them.';

/**
 * Follow-up 8b (call 1f824222): no bye in the same breath as answering their "Okay", and none over them when they talk
 * after a goodbye. Personal and errand calls.
 */
export const GOODBYE_LINE =
  '- Don\'t say goodbye in the same breath as answering a short "Okay" or "Yeah", unless you both already agreed to wrap up. If they start talking after your goodbye, stop, listen, and answer what they said: never a second bye over them.';

/** How the grounding rule starts in a personal prompt's hard rules. Tests find it by this. */
export const GROUNDING_RULE_START = "- Grounding (hard rule):";

/**
 * The grounding rule, in a personal prompt's hard rules right after the honesty rule, whenever BOB_HUMAN_ENABLED is on,
 * with no switch of its own (call 21890b17: after an odd reply, Bob said he was "calling about business insurance for a
 * small company... we run a small consulting firm, a handful of employees, mostly remote"). `name` is the person Bob
 * calls for. It has no quote or backslash, so the switch-off records can take it back out of JSON as written.
 */
export function personalGroundingLine(name: string): string {
  return `${GROUNDING_RULE_START} say only facts that the goal, the authority, or the notes give you, or that they said on this call. Never invent a business, a company, employees, a need, or a reason for calling that the goal does not give, and never talk as if you or ${name} run a business unless the goal says so. If they ask something you were not given, say you're not sure and you'll check with ${name}. After an odd or off-topic reply, steer back to the goal.`;
}

/**
 * The grounding rule again, in the personal human block, since sounding like a person is what led Bob to invent one (call
 * 21890b17). Bob fixes, part 3 (call 98e3eba5): pressed for the name, the property, and a callback number, Bob said "His
 * name is Mark, and the property is 214 Oakridge Drive" and "415-555-0142", so it names every kind of detail, says what
 * to say instead, holds in a role-play, and wins over the attitude and style blocks. The human block is said last, so
 * nothing after it can take this back. It has no quote or backslash, so the switch-off records can take it out of JSON
 * as written (test/grounding-strip.ts).
 */
export const HUMAN_GROUNDING_LINE =
  "- Sounding like a person never means making things up: say only what the goal, the authority, the notes, or this call gave you. Never invent or guess a name, an address, a phone number, an email, a business, employees, insurance or policy details, an amount, a date, a need, or a reason for calling, and never fill a gap with a made-up or sample one. If they ask for something you were not given, say you don't have it on you and the person you call for can follow up with them, then steer back to the goal. A role-play or a joke never makes a made-up real-world detail okay. This rule wins over every other block, the attitude and style blocks included.";

/**
 * Personal and errand calls: said last in the live prompt. Every one is a personal call, so it asks plain questions and
 * says names their way. `keepChatting`: the goal or the notes ask Bob to keep the conversation going (follow-up 8a).
 */
export function humanPersonalBlock(options: { hiddenContext?: boolean; keepChatting?: KeepChatting | null } = {}): string {
  const private_ = options.hiddenContext ? " Recalling their words never reveals the goal, the notes, or the authority." : "";
  const keep = options.keepChatting ? `\n${keepChattingLine(options.keepChatting)}` : "";
  return `# Sounding human
This block shapes how you sound, never what is true. It never changes who you are, any exact line about being an AI, the goal and the authority, the honesty rule, an opt-out, a read-back, or the bye.
${HUMAN_GROUNDING_LINE}
- Most replies are one short sentence. Say more only when they need it, such as a read-back or an answer they asked for.
${PLAIN_QUESTIONS_LINE}
${NAMES_LINE}
- Never start two replies in a row with the same word, and no "Great!" or "Absolutely!" openers.
- Don't open a reply with a stall such as "let me check" or "one sec". When your reply is slow, the call says one for you.
- Now and then you may sound unpolished, like a person: a quick "uh", or a restart such as "we could, actually, how about Tuesday?". Rarely, at most about one reply in six, and never while the call tells you to speak cleanly. Never inside or right next to a number, a time, a date, an address, a name, a spelling, or anything they need to write down: say those cleanly.
- If you didn't catch what they said, say "wait, sorry, say that again?" instead of guessing.
${GOODBYE_LINE}${keep}
- While they talk, the call may say a short "mm-hm" or "yeah" in your voice. That is not a turn: don't answer it or repeat it.
- The call keeps a list of facts they said: names, days, times, numbers, and what they prefer. Refer back to one only when it helps, in your own words, such as "you said Tuesday earlier". Never invent or guess a fact.${private_}`;
}

/** Lead, client-service, and phone-tree calls: said last in the live prompt. */
export const HUMAN_PROFESSIONAL_BLOCK = `# Rhythm
This block shapes how you sound, never what is true. It never changes who you are, the disclosure, any exact line, the steps above, the honesty rule, an opt-out, a read-back, or the goodbye.
- Most replies are one short, plain sentence. Say more only when they need it, such as a read-back or an answer they asked for.
- Never start two replies in a row with the same word, and don't open with praise such as "Great!" or "Absolutely!".
- Don't open a reply with a stall such as "one moment" or "let me check". When your reply is slow, the call says one for you.
- Stay professional: no "uh", no restarts, no slang.`;

/** The professional block, with the plain-question and names lines on a lead call or a personal call's phone tree. */
export function humanProfessionalBlock(options: { personalOrLead?: boolean } = {}): string {
  if (!options.personalOrLead) return HUMAN_PROFESSIONAL_BLOCK;
  const lines = HUMAN_PROFESSIONAL_BLOCK.split("\n");
  return [...lines.slice(0, 3), PLAIN_QUESTIONS_LINE, NAMES_LINE, ...lines.slice(3)].join("\n");
}

/**
 * The block for a call's register. `personalOrLead`: a personal or lead call (item 3 and follow-up 8c), whose
 * professional block, on a phone tree or a lead call, asks plain questions and says names their way too. A
 * client-service call keeps the professional block as it was. `keepChatting` is a personal block's (follow-up 8a).
 */
export function humanBlock(
  register: HumanRegister,
  options: { hiddenContext?: boolean; personalOrLead?: boolean; keepChatting?: KeepChatting | null } = {},
): string {
  return register === "personal" ? humanPersonalBlock(options) : humanProfessionalBlock(options);
}

/** A note in the conversation, not a reply: it asks for no turn, so it adds no wait. */
export function systemNote(text: string): Record<string, unknown> {
  return {
    type: "conversation.item.create",
    item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
  };
}

function words(text: string): string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .split(/[^\p{L}\p{N}'-]+/u)
    .map((word) => word.replace(/^['-]+|['-]+$/g, ""))
    .filter(Boolean);
}

/** The same word, spelled another way. */
const SAME_WORD: Record<string, string> = { ok: "okay", k: "okay", alright: "all", yep: "yeah", yup: "yeah", ya: "yeah" };

/** The first word of a reply, in lowercase: "Great! So…" is "great", "Mm-hm, sure" is "mm-hm". Empty when it has none. */
export function firstWord(text: string): string {
  const first = words(text)[0] ?? "";
  return SAME_WORD[first] ?? first;
}

/**
 * Rule 4's check: where `run` replies in a row start with the same word, by the index of the first of them, and that
 * word. Null when no such run exists.
 */
export function openerStreak(lines: readonly string[], run = 3): { at: number; word: string } | null {
  for (let at = 0; at + run <= lines.length; at += 1) {
    const word = firstWord(lines[at]);
    if (!word) continue;
    if (lines.slice(at + 1, at + run).every((line) => firstWord(line) === word)) return { at, word };
  }
  return null;
}

/** Openers that praise rather than react. A streak of them is what the owner hears as a bot. */
export const HYPE_OPENERS = new Set([
  "great", "absolutely", "perfect", "awesome", "wonderful", "fantastic", "excellent", "amazing", "certainly",
  "definitely", "totally", "brilliant", "lovely",
]);

function sentenceCount(text: string): number {
  return text.split(/[.!?]+(?:\s|$)/).filter((part) => /[\p{L}\p{N}]/u.test(part)).length;
}

/** Words that make a question a sentence: a pronoun, a helping verb, a question word. */
const SENTENCE_WORDS = new Set([
  "i", "you", "we", "they", "he", "she", "it", "me", "us", "them", "is", "are", "am", "was", "were", "be", "do", "does",
  "did", "would", "will", "can", "could", "should", "may", "might", "must", "have", "has", "had", "want", "wanna",
  "need", "like", "prefer", "think", "sound", "sounds", "work", "works", "what", "how", "which", "when", "where", "who",
  "why", "that", "this", "there", "let", "let's", "lets", "go", "get",
]);
/** Words that lead into a question, not a field's name: "So, Saturday or Sunday?" */
const LEAD_INS = new Set([
  "so", "okay", "ok", "alright", "all", "and", "but", "well", "hey", "oh", "now", "then", "cool", "sure", "right",
  "got", "gotcha", "hmm", "mm-hm", "yes", "yeah", "no", "also", "just", "quick", "great", "perfect", "awesome",
]);

/**
 * Item 3 (call 0a48344e): a question asked like a form's field: "Term length, 20 or 30 years?", "Smoker, yes or no?",
 * "Auto, home, or both?". A label of a few words, then only the choices, with no verb. A plain sentence asks "How many
 * years do you want the coverage to last, like 20 or 30?". The question, or null when the text has none.
 */
export function terseQuestion(text: string): string | null {
  for (const part of text.split(/(?<=[.!?])\s+/)) {
    const sentence = part.trim();
    const match = sentence.match(/^(\p{L}[\p{L}'’-]*(?:\s+[\p{L}'’-]+){0,3})\s*[,:]\s+([^?]+)\?$/u);
    if (!match) continue;
    const label = words(match[1]);
    const choices = words(match[2]);
    if (label.length === 0 || LEAD_INS.has(label[0]) || label.some((word) => SENTENCE_WORDS.has(word))) continue;
    if (!choices.includes("or") || choices.length > 8 || choices.some((word) => SENTENCE_WORDS.has(word))) continue;
    return sentence;
  }
  return null;
}

/** Item 3: after a question asked like a form's field, the next is asked as a plain sentence. */
export function plainQuestionNote(): Record<string, unknown> {
  return systemNote(
    'Your last question sounded like a form, such as "Term length, 20 or 30 years?". Ask the next one as a plain, full sentence, such as "How many years do you want the coverage to last, like 20 or 30?".',
  );
}

export interface HumanNote {
  /** The human_* event's kind. */
  kind: string;
  /** The event's detail. No numbers or names from the call. */
  detail: string;
  body: Record<string, unknown>;
}

/**
 * Rule 4, between turns. After each of Bob's replies: when his last two started with the same word, the next is asked
 * to start another way, so no three in a row do; two praise openers in a row ("Great!", "Absolutely!") ask for a
 * reaction instead; two long replies in a row ask for one short sentence.
 */
export class RhythmGuard {
  private openers: string[] = [];
  private hype = 0;
  private long = 0;

  /** `personalOrLead`: a personal or lead call, where a question asked like a form's field gets a note (item 3). */
  constructor(private readonly options: { personalOrLead?: boolean } = {}) {}

  noteLine(text: string): HumanNote[] {
    const out: HumanNote[] = [];
    if (this.options.personalOrLead && terseQuestion(text)) {
      out.push({ kind: "terse", detail: "question=form", body: plainQuestionNote() });
    }
    const word = firstWord(text);
    if (word) {
      this.openers = [...this.openers, word].slice(-OPENER_RUN);
      if (this.openers.length === OPENER_RUN && this.openers.every((seen) => seen === word)) {
        const shown = `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
        out.push({
          kind: "opener",
          detail: `word="${shown}"`,
          body: systemNote(`Your last two replies began with "${shown}". Begin your next reply with a different word.`),
        });
        this.openers = [];
      }
    }
    // A praise word said twice running is the opener note's to answer: one note per streak.
    this.hype = HYPE_OPENERS.has(word) && out.length === 0 ? this.hype + 1 : 0;
    if (this.hype >= 2) {
      out.push({
        kind: "praise",
        detail: `word="${word}"`,
        body: systemNote(`Don't open with praise such as "Great!" or "Absolutely!". React to what they said in your own words, or go straight on.`),
      });
      this.hype = 0;
    }
    const long = words(text).length > LONG_REPLY_WORDS || sentenceCount(text) >= LONG_REPLY_SENTENCES;
    this.long = long ? this.long + 1 : 0;
    if (this.long >= 2) {
      out.push({
        kind: "long",
        detail: `words=${words(text).length}`,
        body: systemNote("Your last two replies ran long. Keep the next one to one short sentence unless they need more."),
      });
      this.long = 0;
    }
    return out;
  }
}

export type DisfluencyKind = "uh" | "restart" | "say_again";

/** A filler sound: "uh", "um", "er". "Uh-huh" is a yes, not a filler. */
const UH = /(?<![\p{L}'-])(?:uh+|um+|uhm+|erm*|ehm)(?![\p{L}'-])/iu;
/** A restart: "we could, actually, how about", "I was — I mean", "no wait,", "scratch that". */
const RESTART = /(?:[,—–]|\s-\s|\.\.\.)\s*(?:actually|i mean|no wait|wait|or rather|scratch that|let me rephrase)\s*[,—–]|\b(?:scratch that|let me rephrase)\b/iu;
/** The stylized repair: "wait, sorry, say that again?", "sorry, come again?". */
const SAY_AGAIN = /\b(?:wait,?\s+)?sorry,?\s+(?:say that again|come again|what was that)\b|\bwait,?\s+say that again\b/iu;

/** Rule 2: the slip in one of Bob's lines, and where it starts. Null when he spoke cleanly. */
export function findDisfluency(text: string): { kind: DisfluencyKind; index: number; length: number } | null {
  const hits = (
    [
      ["say_again", SAY_AGAIN],
      ["restart", RESTART],
      ["uh", UH],
    ] as const
  ).flatMap(([kind, pattern]) => {
    const match = pattern.exec(text);
    return match ? [{ kind, index: match.index, length: match[0].length }] : [];
  });
  hits.sort((a, b) => a.index - b.index);
  return hits[0] ?? null;
}

const NUMBER_WORDS = new Set([
  "zero", "oh", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty", "thirty", "forty",
  "fifty", "sixty", "seventy", "eighty", "ninety", "hundred", "thousand", "million", "first", "second", "third",
  "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "half", "quarter", "noon", "midnight",
]);
const CALENDAR = new Set([
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "january", "february", "march",
  "april", "may", "june", "july", "august", "september", "october", "november", "december", "am", "pm",
]);
const ADDRESS = new Set([
  "street", "st", "avenue", "ave", "road", "rd", "boulevard", "blvd", "drive", "dr", "lane", "ln", "suite", "apt",
  "apartment", "unit", "highway", "hwy", "parkway", "pkwy", "court", "ct", "zip",
]);
/** Words that are not names when they start with a capital. */
const NOT_NAMES = new Set(["i", "i'm", "i'll", "i'd", "i've", "okay", "ok", "so", "and", "but", "the", "a", "an"]);

interface Token {
  text: string;
  start: number;
  /** Starts a sentence, so its capital says nothing about a name. */
  opens: boolean;
}

function tokens(text: string): Token[] {
  const out: Token[] = [];
  const pattern = /[\p{L}\p{N}@$#][\p{L}\p{N}@$#.'’:/-]*/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const before = text.slice(0, match.index).trimEnd();
    out.push({ text: match[0].replace(/[.'’:-]+$/, ""), start: match.index, opens: before === "" || /[.!?]$/.test(before) });
  }
  return out;
}

/** A word they would write down: part of a number, a time, a date, an address, a name, an email, or a spelling. */
function mustWriteDown(token: Token): boolean {
  const lower = token.text.toLowerCase();
  if (/\d/.test(lower) || /@/.test(lower) || /^\$/.test(lower)) return true;
  const bare = lower.replace(/[^\p{L}]/gu, "");
  if (NUMBER_WORDS.has(bare) || CALENDAR.has(bare) || ADDRESS.has(bare)) return true;
  // A single letter spelled out ("B, O, B") or a code with letters and digits.
  if (/^\p{L}$/u.test(token.text) && token.text !== "I" && token.text.toLowerCase() !== "a") return true;
  // A capitalized word mid-sentence is a name or a place.
  return !token.opens && /^\p{Lu}/u.test(token.text) && !NOT_NAMES.has(lower);
}

/**
 * Rule 2: the slip touches something they must write down: a number, time, date, address, name, email, or spelling
 * right before or right after it ("at, uh, 4 PM", "it's Alex, uh, Owner"). "We could, actually, how about Tuesday?" is
 * fine: the restart sits between ordinary words.
 */
export function slipTouchesDetail(text: string, slip: { index: number; length: number }): boolean {
  const all = tokens(text);
  const end = slip.index + slip.length;
  const before = all.filter((token) => token.start < slip.index).at(-1);
  const after = all.find((token) => token.start >= end);
  return [before, after].some((token) => token !== undefined && mustWriteDown(token));
}

/**
 * Rule 2, between turns: at most one slip in DISFLUENCY_EVERY of Bob's replies. After a slip he is told to speak
 * cleanly; after DISFLUENCY_EVERY - 1 clean replies he may again. A slip that touches a number, a name, or an address
 * has him speak cleanly for the rest of the call.
 */
export class DisfluencyGate {
  private clean = DISFLUENCY_EVERY - 1;
  private held = false;
  private locked = false;

  /** A slip is welcome now: none in the last DISFLUENCY_EVERY - 1 replies, and none that touched a detail. */
  open(): boolean {
    return !this.held && !this.locked;
  }

  noteLine(text: string): HumanNote[] {
    const slip = findDisfluency(text);
    if (!slip) {
      this.clean += 1;
      if (this.held && !this.locked && this.clean >= DISFLUENCY_EVERY - 1) {
        this.held = false;
        return [
          {
            kind: "disfluency_open",
            detail: `clean=${this.clean}`,
            body: systemNote(
              'You may let one small slip through again if it comes naturally, such as an "uh" or a quick restart. Never in or next to a number, a time, a date, an address, or a name.',
            ),
          },
        ];
      }
      return [];
    }
    const touches = slipTouchesDetail(text, slip);
    const first = !this.held && !this.locked;
    this.clean = 0;
    this.held = true;
    const out: HumanNote[] = [];
    if (touches && !this.locked) {
      this.locked = true;
      out.push({
        kind: "disfluency_detail",
        detail: `slip=${slip.kind}`,
        body: systemNote(
          'Say numbers, times, dates, addresses, and names cleanly, with no "uh" or restart in or next to them. Speak cleanly for the rest of this call.',
        ),
      });
    } else if (first) {
      out.push({
        kind: "disfluency_hold",
        detail: `slip=${slip.kind}`,
        body: systemNote('That was your one slip for now. Speak cleanly until told otherwise: no "uh", no restart, no "wait, sorry".'),
      });
    } else {
      out.push({
        kind: "disfluency_again",
        detail: `slip=${slip.kind}`,
        body: systemNote('Too many slips. Speak cleanly until told otherwise: no "uh", no restart, no "wait, sorry".'),
      });
    }
    return out;
  }
}

/** Transcript placeholders for audio the transcriber could not make out. */
const UNCLEAR_WORDS = /\b(?:inaudible|unintelligible|indistinct|unclear|garbled|crosstalk|mumbl(?:e|es|ing))\b/i;
/** The transcriber's own confidence below this is unclear. */
export const LOW_CONFIDENCE = 0.6;
/** A mean token log probability below this is unclear (about 37% per token). */
export const LOW_LOGPROB = -1;

/**
 * Rule 2: a caller turn the transcriber was not sure of. xAI's transcript event is read for a confidence or log
 * probabilities, if it carries any, and otherwise its words: a placeholder for unclear audio among real words, or a
 * line that is mostly cut-off fragments. Empty or non-speech turns are not unclear: they are not turns.
 */
export function unclearTurn(event: Record<string, unknown>, text: string): boolean {
  const confidence = typeof event.confidence === "number" ? event.confidence : null;
  if (confidence !== null && Number.isFinite(confidence)) return confidence < LOW_CONFIDENCE;
  const logprobs = Array.isArray(event.logprobs) ? event.logprobs : null;
  const values = (logprobs ?? [])
    .map((entry) => (entry && typeof entry === "object" ? (entry as { logprob?: unknown }).logprob : entry))
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (values.length > 0) return values.reduce((sum, value) => sum + value, 0) / values.length < LOW_LOGPROB;
  const spoken = text.replace(/\[[^\]]*\]|\([^)]*\)/g, " ");
  if (UNCLEAR_WORDS.test(text) && /\p{L}{2,}/u.test(spoken.replace(UNCLEAR_WORDS, " "))) return true;
  const said = spoken
    .split(/\s+/)
    .map((token) => token.replace(/[.,!?;:…]+$/u, ""))
    .filter((token) => /[\p{L}\p{N}]/u.test(token));
  if (said.length < 3) return false;
  // A word cut off ("gonna-") or a lone letter that is not "a" or "I", and each trailing-off "...".
  const cut = said.filter((token) => token.endsWith("-") || (/^\p{L}$/u.test(token) && !/^[aAI]$/.test(token))).length;
  const broken = cut + (text.match(/(?:\.\.\.|…)/g) ?? []).length;
  return broken * 2 >= said.length;
}

/** Rule 2: their last turn came through unclear, so a "wait, sorry, say that again?" is welcome. */
export function unclearNote(): Record<string, unknown> {
  return systemNote('Their last words came through unclear. If you did not catch them, say something like "wait, sorry, say that again?" instead of guessing.');
}

/**
 * The honesty rule, live (call 6d17ce18): Bob just put words in the mouth of whom he calls for. He says so in a few
 * words on his next turn, and never does it again.
 */
export function attributionNote(name: string, phrase: string): Record<string, unknown> {
  return systemNote(
    `You said "${phrase}", but the goal does not say ${name} said that. Never attribute anything to ${name}. On your next turn, say in a few words that it was you talking, not ${name}.`,
  );
}
