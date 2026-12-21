import { hasFarewell } from "./natural.js";

// GOAL_COMPLETION_ENABLED. The owner's prod test calls of 2026-11-01:
// - f55e484b: "I'll let him know. Take care, bye!" with half the goal done, for a "him" the callee could not place
//   (no intro, so Alex was never named).
// - 5ab38317 and 76bc59cb: the call ended on a read-back of an address and a number, with no goodbye.
// - 22070ada: Bob got the list of info but never the callback time, restated the ask once, and quit.
// On a personal person call the prompt has Bob check every part of the goal before his goodbye, ask again for a missing
// part in other words, name the person he calls for, and end on a goodbye, never a read-back. The session turns down
// an end_call that comes right after a read-back with no goodbye after it, but never after their own goodbye or a
// possible opt-out.

/** Words that start another thing to do or find out, after "and". */
export const NEXT_TASK =
  "(?:also\\s+)?(?:ask|get|find out|see if|see whether|check|confirm|tell|book|schedule|figure out|make sure|request|write down|pick up|set up|arrange|remind|when|what time|whether|if|a good time|the best time|a time|a callback)\\b";

/** Abbreviations whose period ends no sentence. */
const ABBREVIATION = "(?<!\\b(?:Mr|Mrs|Ms|Dr|St|Jr|Sr|Mt|Ave|Blvd|Rd|Apt|Ste|No|vs|etc|e\\.g|i\\.e)\\.)";

const SENTENCE = new RegExp(`${ABBREVIATION}(?<=[.!?])\\s+(?=[A-Z0-9"'(])`);
const SEPARATORS = [
  /\s*;\s*/,
  /,?\s+(?:and then|and also|as well as|plus)\s+/i,
  new RegExp(`,\\s*and\\s+(?=${NEXT_TASK})`, "i"),
  new RegExp(`\\s+and\\s+(?=${NEXT_TASK})`, "i"),
];
const MAX_PARTS = 6;

function cleanPart(text: string): string {
  return text
    .replace(/^(?:and|also|then|plus)\s+/i, "")
    .replace(/[\s.,;:!?]+$/, "")
    .trim();
}

/**
 * The parts of a goal, each one a thing to do or find out: "Get the list of documents they need for the lease, and a
 * good time for Alex to call back." is two. It splits only where the goal plainly moves on, at a sentence, a semicolon,
 * "and then", "and also", or an "and" that starts another ask ("and when", "and a good time"), so "Tam and Phi's
 * party" stays whole. A goal of one part is given back as written. At most six parts, the rest kept in the sixth.
 */
export function goalParts(goal: string): string[] {
  const text = goal.replace(/\s+/g, " ").trim();
  if (!text) return [];
  let parts = text.split(SENTENCE);
  for (const separator of SEPARATORS) parts = parts.flatMap((part) => part.split(separator));
  const cleaned = parts.map(cleanPart).filter((part) => part.length >= 3);
  if (cleaned.length < 2) return [text];
  if (cleaned.length <= MAX_PARTS) return cleaned;
  return [...cleaned.slice(0, MAX_PARTS - 1), cleaned.slice(MAX_PARTS - 1).join("; ")];
}

const CALLBACK =
  /\b(?:call(?:s|ing|ed)?\s+(?:\S+\s+){0,3}?back|call-?backs?|(?:good|best|better)\s+time\s+(?:for\s+\S+\s+)?to\s+(?:call|reach|ring|talk)|(?:best|good)\s+time\s+to\s+reach|reach\s+(?:him|her|them|you)\b)/i;

/** A part of the goal, or a line, that asks for a time to call back: "a good time for Alex to call back". */
export function asksForCallbackTime(text: string): boolean {
  return CALLBACK.test(text);
}

const DIGIT_WORD = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)";
const STREET =
  "(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|way|court|ct|place|pl|parkway|pkwy|highway|hwy|circle|cir|terrace|ter|trail|trl|loop|freeway|fwy|square|sq)";

/** What a read-back has in it: a phone number, a long number or a code, a street address, a unit, or an email. */
const READ_BACK = [
  /\d(?:[\s().-]*\d){6,}/g,
  /\b\d{4,}\b/g,
  new RegExp(`\\b${DIGIT_WORD}(?:[\\s,.-]+${DIGIT_WORD}){6,}\\b`, "gi"),
  new RegExp(`\\b\\d{1,6}[a-z]?\\s+(?:[\\w.'’-]+\\s+){0,4}?${STREET}\\b\\.?`, "gi"),
  /\b(?:apartment|apt|suite|ste|unit)\.?\s*#?\s*\d+[a-z]?\b/gi,
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g,
  /\bat\s+(?:gmail|yahoo|hotmail|outlook|icloud|aol|live|me)\s+dot\s+(?:com|net|org)\b/gi,
  /\b(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{2,}(?:-[A-Z0-9]+)*\b/g,
];

/** Where the last read-back in a line ends, or -1 when the line reads nothing back. */
export function readBackEnd(text: string): number {
  let end = -1;
  for (const pattern of READ_BACK) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      // A code is letters and digits together, five or more, such as AB12C9; "2B" or "I5" is not.
      if (pattern === READ_BACK[READ_BACK.length - 1] && match[0].replace(/-/g, "").length < 5) continue;
      end = Math.max(end, (match.index ?? 0) + match[0].length);
    }
  }
  return end;
}

/**
 * Bob's line reads back a number, an address, an email, or a code, and says no goodbye after it: "Got it, 713 555 0199,
 * 1234 Main Street, apartment 5." A goodbye said after the read-back ends it well; one said before it does not.
 */
export function endsOnReadBack(text: string, vietnamese = false): boolean {
  const end = readBackEnd(text);
  if (end < 0) return false;
  return !hasFarewell(text.slice(end), vietnamese);
}

/**
 * The "# This call" line that lists the goal's parts, as goalParts reads them, for a goal of two parts or more. Null for
 * a goal of one part: the goal line says it all.
 */
export function goalPartsLine(goal: string): string | null {
  const parts = goalParts(goal);
  if (parts.length < 2) return null;
  return `- The goal has ${parts.length} parts, and each one is needed: ${parts.map((part, index) => `(${index + 1}) ${part}`).join("; ")}.`;
}

/** The hard rule that checks every part of the goal before the goodbye. A goal that asks for a callback time says so. */
export function goalCheckLine(name: string, goal: string): string {
  const callback = goalParts(goal).some(asksForCallbackTime)
    ? ` A time to call back is a part of its own: if you do not have it yet, ask for it plainly, such as "When's a good time for ${name} to call you back?"`
    : "";
  return `- Before you say goodbye, check that you have every part of the goal: a goal can ask for more than one thing, such as a list of things and a time to call back. For each part you do not have yet, ask for it again at least once more, in different words, before you give up.${callback} If a part is still missing after that, say goodbye anyway, and call record_personal_result with partially, with what is missing in next_steps.`;
}

/**
 * The hard rule that the last line is a goodbye, never a read-back. `selfCall` is a call to the person it is for, who
 * is not told "I'll let you know" about themself.
 */
export function lastLineGoodbyeRule(name: string, selfCall = false): string {
  const bye = selfCall ? "Alright, take care, bye!" : `Alright, I'll let ${name} know. Take care, bye!`;
  return `- Your last line is always a natural goodbye, such as "${bye}", never a read-back. After you read back a number or an address, ask if you got it right and wait for them to confirm, then say goodbye, and only then call end_call.`;
}

/**
 * The hard rule that names the person Bob calls for (call f55e484b: "I'll let him know", for a him no one named). Bob
 * fixes, part 3 (call 98e3eba5): "I'll let him know" and "time for him to call back" still came out with no intro, so
 * it names every pronoun, and the callback ask too.
 */
export function namePrincipalRule(name: string): string {
  return `- Always say "${name}" when you mean the person you call for, never "him", "he", or "his", unless you said "${name}" earlier in the same sentence: the person on the phone may not know who that is. Say "I'll let ${name} know" and "a good time for ${name} to call you back", never "I'll let him know" or "a time for him to call back".`;
}

/** A pronoun for a man, as a whole word. */
const MALE_PRONOUN = /(?<![\p{L}\p{N}'’])(?:he|him|his|himself|he['’]s|he['’]ll|he['’]d)(?![\p{L}\p{N}'’])/iu;
/**
 * Someone else a "he" may be: a man named by his pronoun or by what he is to them, or a person they just asked or
 * spoke about (call 98e3eba5: "What's the homeowner's name?" got "His name is ...", about the homeowner).
 */
const MALE_REFERENT =
  /(?<![\p{L}\p{N}'’])(?:he|him|his|himself|he['’]s|he['’]ll|he['’]d|husband|son|father|dad|daddy|brother|boyfriend|fianc[eé]|grandpa|grandfather|uncle|nephew|stepdad|stepson|man|guy|gentleman|mr\.?|sir|owner|homeowner|landlord|tenant|manager|boss|client|customer|patient|insured|policyholder|applicant|adjuster|contractor|doctor|dentist|kid|child|roommate|neighbor|neighbour|coworker)(?:s|['’]s)?(?![\p{L}\p{N}'’])/iu;
/** How many of their latest lines may name the man a "he" of Bob's is: the one he answers. */
const REFERENT_LINES = 1;

/** Lowercase, accents folded, apostrophes straight: "Alex" and "alex" are the same name. */
function folded(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[’‘]/g, "'");
}

function namesPrincipal(text: string, name: string): boolean {
  const who = folded(name).trim();
  if (!who) return false;
  const escaped = who.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u").test(folded(text));
}

/**
 * GOAL_COMPLETION_ENABLED (call 98e3eba5): the "he", "him", or "his" in Bob's line that the person on the phone cannot
 * place, in lowercase, or null. A line that names `name` before it, or with a man in it before it ("Your dad? Sure, I'll
 * wait for him."), places it, and so does their latest line (`heard`, oldest first) when it names `name` or a man or
 * person of their own ("My husband isn't here.", "What's the homeowner's name?").
 */
export function unnamedPrincipal(line: string, name: string, heard: readonly string[] = []): string | null {
  const match = MALE_PRONOUN.exec(line);
  if (!match) return null;
  const before = line.slice(0, match.index);
  if (namesPrincipal(before, name) || MALE_REFERENT.test(before)) return null;
  const latest = heard.slice(-REFERENT_LINES);
  if (latest.some((said) => MALE_REFERENT.test(said))) return null;
  if (latest.length > 0 && namesPrincipal(latest[latest.length - 1], name)) return null;
  return folded(match[0]);
}

/** GOAL_COMPLETION_ENABLED: how many name notes one call gets. */
export const PRINCIPAL_NOTES_MAX = 2;

/**
 * GOAL_COMPLETION_ENABLED: a note in the conversation, not a reply, after Bob said an unnamed "him" (call 98e3eba5). It
 * asks for nothing, so it adds no wait, and the line already said is left as it was.
 */
export function principalNameNote(name: string, word: string): Record<string, unknown> {
  const text = `You just said "${word}". If that was ${name}, the person on the phone may not know who you mean, since nobody named ${name} first. From now on say "${name}" for ${name}, such as "I'll let ${name} know", never "him" or "he", unless you said "${name}" earlier in the same sentence.`;
  return {
    type: "conversation.item.create",
    item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
  };
}

/** Said after record_personal_result's own description. */
export const RECORD_PARTIAL_NOTE =
  " Use partially when a part of the goal is still missing after you asked for it again in other words, and put what is missing in next_steps.";

/** Said after end_call's own description. */
export const END_CALL_GOODBYE_NOTE =
  " Your goodbye is your last line, never a read-back: after you read back a number or an address, wait for them to confirm, and say goodbye first.";

/** How many end_calls after a read-back the session turns down. A third ends the call, as today. */
export const READ_BACK_REFUSALS_MAX = 2;

/** What end_call answers when it comes right after a read-back with no goodbye after it. */
export const READ_BACK_NOT_GOODBYE =
  "Not ended: your last line was a read-back, not a goodbye. Ask if you got it right, wait for their answer, say a natural goodbye, then call end_call.";

function byeFor(name: string, selfCall: boolean): string {
  return selfCall ? "Alright, take care, bye!" : `Alright, I'll let ${name} know. Take care, bye!`;
}

/**
 * What Bob is asked once an end_call is turned down. The first time: a goodbye now if they confirmed the read-back or
 * want to go, and otherwise a check of it. The second time: a goodbye now.
 */
export function readBackAsk(name: string, selfCall: boolean, attempt: number): Record<string, unknown> {
  const bye = byeFor(name, selfCall);
  const instructions =
    attempt <= 1
      ? `Your last line was a read-back, not a goodbye, so the call is still on. If they already confirmed it, or they want to go, say a natural goodbye now, such as "${bye}", then call end_call. If not, ask in a few words if you got it right, then stop and wait for their answer.`
      : `Your last line was still a read-back, not a goodbye. Say a natural goodbye now, such as "${bye}", then call end_call.`;
  return { type: "response.create", response: { instructions } };
}
