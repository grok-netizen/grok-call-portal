// BOB_HUMAN_ENABLED's grounding rule (call 21890b17): with the switch on, a personal prompt's hard rules get one line
// that starts with GROUNDING_START, and the personal human block one that starts with HUMAN_GROUNDING_START. Stream
// records made on main 26b5704, before the rule, compare what a BOB_HUMAN_ENABLED call does now with those two lines
// taken back out: as each is written in a prompt, and inside the JSON of a message to xAI. Neither line has a quote or a
// backslash in it, so in JSON it runs to the next escaped newline or the end of the string. Nothing else is touched,
// so a record still matches only when those lines are the whole difference.
//
// The starts are written out here, not imported, so the same strip runs on main 26b5704, where they are not in the
// source yet and it changes nothing. test/bob-call-fixes.test.ts holds them to the source's own constants.

export const GROUNDING_START = "- Grounding (hard rule):";
export const HUMAN_GROUNDING_START = "- Sounding like a person never means making things up:";

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const STARTS = `(?:${escape(GROUNDING_START)}|${escape(HUMAN_GROUNDING_START)})`;
/** In a prompt: the line runs to the end of its line. */
const RAW = new RegExp(`\\n${STARTS}[^\\n]*`, "g");
/** In JSON text: a newline is written as a backslash and n. */
const ESCAPED = new RegExp(`\\\\n${STARTS}[^"\\\\]*`, "g");

/** `value` with the grounding lines taken out of every string in it, at any depth of plain objects and arrays. */
export function withoutGrounding<T>(value: T): T {
  if (typeof value === "string") return value.replace(RAW, "").replace(ESCAPED, "") as T;
  if (Array.isArray(value)) return value.map((item) => withoutGrounding(item)) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutGrounding(item)])) as T;
  }
  return value;
}
