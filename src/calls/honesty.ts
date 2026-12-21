// Always on, on every call type: no switch turns it off (follow-up 3 from the owner's live retest, the Jordan call 6d17ce18).
//
// On that call (person mode, 191 s, with BOB_ATTITUDE_ENABLED, REPLY_DEDUP_ENABLED, and HIDDEN_CONTEXT_GUARD_ENABLED
// on) the goal only said that Tam and Phi are hosting a Halloween party. Bob said "Tam and Phi always throw a good
// one", later called it "just what Owner's told me", and when Jordan pressed him admitted "that was me talking, not
// Owner." So every live prompt says where a fact may come from, and that nothing is put in the mouth of the person Bob
// calls for. It sits beside the hidden-context rule (the goal is private context) and the in-call memory
// (BOB_HUMAN_ENABLED: what the other person said): those three are everything Bob knows. Jokes and comebacks about the
// conversation itself stay, so BOB_ATTITUDE_ENABLED's attitude is untouched.

/** How the honesty rule starts on every call type. Tests find it by this. */
export const HONESTY_RULE_START = "- Every fact you state must come from";

/**
 * A personal call's honesty rule, in its hard rules, right after the hidden-context rule when that is on. `name` is the
 * person Bob calls for.
 */
export function personalHonestyLine(name: string): string {
  return `${HONESTY_RULE_START} the goal, the notes, or what was said on this call. Never make up opinions, history, or claims about people, places, or events, such as what someone is like, what they usually do, or how good their parties are. Never attribute anything to ${name}, such as "${name} told me" or "${name} says", unless the goal says ${name} said it. Jokes and comebacks about this conversation are fine; made-up facts are not.`;
}

/** A lead or client-service call's honesty rule: Bob speaks for the caller, and the agency's facts are the instructions'. */
export const AGENCY_HONESTY_BLOCK = `# Honesty
${HONESTY_RULE_START} these instructions, the facts you were given, or what was said on this call. Never make up opinions, history, or claims about people, places, products, or events, and never attribute anything to the owner or anyone at the caller, such as "our agent said" or "the agency says", unless these instructions state it.`;

/** A lead or client-service live prompt with the honesty block after its own rules. */
export function withAgencyHonesty(instructions: string): string {
  return `${instructions}\n\n${AGENCY_HONESTY_BLOCK}`;
}

/** Words that pass something off as what the person said, thinks, or wants said. */
const ATTRIBUTION_VERBS =
  "(?:told me|tells me|says|said|thinks|thought|mentioned|wants you to know|wanted you to know|swears|always says)";

/** Folded for comparing a line with its sources: lowercase, plain apostrophes, single spaces, no other punctuation. */
function folded(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The places in Bob's line that put words in `name`'s mouth: "Owner told me", "Owner says", "just what Owner's told me",
 * "according to Owner". Each is returned folded, unless one of `sources` says it too: the goal, which may give him what
 * Owner said, or the other person's own words on the call, which he may say back. Empty when there are none.
 */
export function attributionsTo(line: string, name: string, sources: readonly (string | null | undefined)[]): string[] {
  const who = folded(name);
  if (!who) return [];
  const said = folded(line);
  const given = sources.map((source) => folded(source ?? "")).filter(Boolean);
  // A letter or digit may not touch either end, in any script: \b only knows ASCII letters.
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${escapeRegExp(who)}(?:'s| has| had)? ${ATTRIBUTION_VERBS}|according to ${escapeRegExp(who)})(?![\\p{L}\\p{N}])`,
    "gu",
  );
  const found = said.match(pattern) ?? [];
  return [...new Set(found)].filter((phrase) => !given.some((source) => source.includes(phrase)));
}
