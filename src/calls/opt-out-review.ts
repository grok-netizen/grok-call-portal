// PERSONAL_OPT_OUT_REVIEW_ENABLED (call 28c49fa2). On a personal call to Jordan, a personal contact, she said "I didn't want to call
// back." Grok took it for an opt-out and called opt_out: her number went on the internal do-not-call list, Bob said "I
// will not call this number again for Alex," and the owner's next personal call to her was refused. The phrase list on the call
// did not match those words; it is loose in other ways too ("You don't call me enough!" and "Don't call him, he's busy"
// both count today), which is right for a lead call, where any sign of an opt-out is honored.
//
// With the switch on, a personal call never adds a number to the do-not-call list and never reads out an opt-out line.
// A clear ask not to be called ("stop calling", "take me off your list", "don't call me again") is logged as a possible
// opt-out for a person to review, and Bob is told to say a short, kind goodbye if they asked to stop. Grok's own opt_out
// on a personal call is logged the same way, with whether their words were clear. Lead and client-service calls do not
// change: their opt-outs stay as strict as they are.

/** A clear ask not to be called again. A vague line ("I didn't want to call back") is not one. */
const CLEAR_OPT_OUT = [
  /\b(?:stop|quit) (?:calling|ringing)\b/,
  /\b(?:don'?t|do not|dont|never) (?:ever )?call (?:me|us|this number|here|my number) (?:again|anymore|any ?more|ever again)\b/,
  /\b(?:never|don'?t ever|do not ever) call (?:me|us|here|this number) again\b/,
  /\b(?:take|remove|delete|drop) (?:me|us|my number|this number|our number) (?:off|from) (?:your|the|this) (?:list|calling list|call list|contact list|database|records?)\b/,
  /\b(?:put|add) (?:me|us|my number|this number) (?:on|to) (?:your|the) (?:do[- ]not[- ]call|dnc|don'?t[- ]call|no[- ]call) list\b/,
  /\b(?:do[- ]not[- ]call|dnc) list\b/,
  /\blose (?:my|this|our) number\b/,
  /\b(?:i|we) (?:don'?t|do not) want (?:any more|anymore|any|more) (?:calls|of these calls|phone calls)\b/,
  /\bunsubscribe\b/,
  /\bopt(?:-| )?(?:me )?out\b/,
];

function folded(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
}

/** Their words ask clearly not to be called again. */
export function clearOptOutIntent(text: string): boolean {
  const said = folded(text);
  return said !== "" && CLEAR_OPT_OUT.some((pattern) => pattern.test(said));
}

/** The transcript's line for a person to review. It says nothing was put on the do-not-call list. */
export function possibleOptOutLine(source: "words" | "tool", words: string, clear: boolean): string {
  const said = words.replace(/\s+/g, " ").trim().slice(0, 160);
  const how = source === "tool" ? "Grok called opt_out" : "Their words read as an opt-out";
  return `Possible opt-out, for a person to review (${how}${clear ? "" : "; their words were not a clear ask"}): "${said}". Nothing was added to the do-not-call list.`;
}

/** What Bob is told, as a note or as opt_out's result, so he answers like a person and promises nothing about calls. */
export const OPT_OUT_REVIEW_NOTE =
  "If they asked you to stop calling or to end the call, say a short, kind goodbye in your own words and call end_call. Never mention a list or whether anyone will call again. If they did not ask that, carry on with the call.";
