// Bob fixes, part 3: what a call does now, with this branch's intended changes put back as they were, so records made on
// older mains still prove that nothing else changed. Each change is put back exactly, as it is written in a prompt, in
// a note to xAI, or in an event. Nothing else is touched, so a record still matches only when these are the whole
// difference. Every old line is written out here, not imported, so the same revert runs on main e51820d, where the new
// lines are not in the source yet and it changes nothing.

/** BOB_HUMAN_ENABLED's human-block grounding line as main e51820d says it. It starts as the new one does. */
export const E51820D_HUMAN_GROUNDING_LINE =
  "- Sounding like a person never means making things up: say only what the goal, the authority, the notes, or this call gave you. Never invent a business, employees, a need, or a reason for calling. If you don't know, say you're not sure and you'll check, then steer back to the goal.";

const HUMAN_GROUNDING_START = "- Sounding like a person never means making things up:";

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The same text inside the JSON of a message: quotes and backslashes escaped. */
const jsonText = (text: string) => JSON.stringify(text).slice(1, -1);

/** Deep map over every string in plain objects and arrays. */
function mapStrings<T>(value: T, fn: (text: string) => string): T {
  if (typeof value === "string") return fn(value) as T;
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn)) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, fn)])) as T;
  }
  return value;
}

/** Deep filter of every array in plain objects and arrays. */
function dropItems<T>(value: T, drop: (item: unknown) => boolean): T {
  if (Array.isArray(value)) return value.filter((item) => !drop(item)).map((item) => dropItems(item, drop)) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, dropItems(item, drop)])) as T;
  }
  return value;
}

/** BOB_HUMAN_ENABLED (bug 1): the human block's grounding line as main e51820d said it. */
export function withE51820dHumanGrounding<T>(value: T): T {
  const raw = new RegExp(`\\n${escape(HUMAN_GROUNDING_START)}[^\\n]*`, "g");
  const escaped = new RegExp(`\\\\n${escape(HUMAN_GROUNDING_START)}[^"\\\\]*`, "g");
  return mapStrings(value, (text) =>
    text.replace(raw, () => `\n${E51820D_HUMAN_GROUNDING_LINE}`).replace(escaped, () => `\\n${jsonText(E51820D_HUMAN_GROUNDING_LINE)}`),
  );
}

/** GOAL_COMPLETION_ENABLED's name rule (bug 3), now and on main e51820d, for one name. */
function nameRules(name: string): [now: string, before: string] {
  return [
    `- Always say "${name}" when you mean the person you call for, never "him", "he", or "his", unless you said "${name}" earlier in the same sentence: the person on the phone may not know who that is. Say "I'll let ${name} know" and "a good time for ${name} to call you back", never "I'll let him know" or "a time for him to call back".`,
    `- When you mean ${name}, say "${name}", not "him" or "he": "I'll let ${name} know", never "I'll let him know".`,
  ];
}

const NAME_RULE_NOW = /- Always say "([^"\\]{1,80})" when you mean the person you call for, never "him"/g;
const NAME_RULE_NOW_JSON = /- Always say \\"([^"\\]{1,80})\\" when you mean the person you call for, never \\"him\\"/g;

/** The note GOAL_COMPLETION_ENABLED sends after an unnamed "him" (bug 3), by how it starts and what it says. */
function isNameNote(item: unknown): boolean {
  if (typeof item === "string") return item.startsWith("principal_name_note ");
  if (!item || typeof item !== "object") return false;
  const event = item as { type?: unknown; item?: { role?: unknown; content?: { text?: unknown }[] } };
  const text = event.item?.content?.[0]?.text;
  return (
    event.type === "conversation.item.create" &&
    event.item?.role === "system" &&
    typeof text === "string" &&
    text.startsWith('You just said "') &&
    text.includes("the person on the phone may not know who you mean")
  );
}

/**
 * GOAL_COMPLETION_ENABLED (bug 3): the prompt's name rule, the pass-it-on line, and Bob's own casual voicemail as main
 * e51820d said them, and no name note. These are the one change this branch makes with the owner's prod switches.
 */
export function withE51820dGoalCompletion<T>(value: T): T {
  const names = new Set<string>();
  mapStrings(value, (text) => {
    for (const match of text.matchAll(NAME_RULE_NOW)) names.add(match[1]);
    for (const match of text.matchAll(NAME_RULE_NOW_JSON)) names.add(JSON.parse(`"${match[1]}"`) as string);
    return text;
  });
  const reverted = mapStrings(dropItems(value, isNameNote), (text) => {
    let out = text;
    for (const name of names) {
      const [now, before] = nameRules(name);
      out = out.split(now).join(before).split(jsonText(now)).join(jsonText(before));
    }
    return out
      .replace(/Say you'll pass it to ([^"\\\n]{1,80}?), who will get back to them\./g, "Say you'll pass it to $1 and he'll get back to them.")
      .replace(/Hit ([^"\\\n]{1,80}?) back when you get a sec\./g, "Hit him back when you get a sec.");
  });
  return reverted;
}

/** Every change this branch makes with BOB_HUMAN_ENABLED and GOAL_COMPLETION_ENABLED and the new switches off, put back. */
export function withE51820dPrompts<T>(value: T): T {
  return withE51820dGoalCompletion(withE51820dHumanGrounding(value));
}
