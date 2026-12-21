// BOB_CALL_FIXES_ENABLED, fix 4 (call a22bca51): the callee picked up with a plain business greeting, "thanks for
// calling the Acme office, are you looking for...", and Bob answered with his self-ID line, "Oh, it's Bob, calling for
// Alex." With the switch on, the no-intro prompt says the line only on an explicit who or name question
// (explicitSelfIdRule in src/calls/personal.ts), and each first turn the server asks for says they asked when the
// classifier below hears it, and that they did not only when their line is plainly about something else. A line about
// who or what Bob is that the classifier cannot place gets no note, and the prompt decides. It is English only: a call in
// another language gets no note.

/** Spoken text, lowercased, with plain apostrophes and single spaces. */
function spoken(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/[’‘`]/g, "'").replace(/\s+/g, " ").trim();
}

/**
 * An explicit question about who is calling: who Bob is, whom he is with or calls for, where he calls from, or his name.
 * A question about whom Bob wants ("who are you looking for?"), what the call is about ("who's this for?", "who is this in
 * reference to?"), or a greeting is not one.
 */
const WHO_IS_CALLING: readonly RegExp[] = [
  // "Who's this?", "Who is that?", "Who's this calling?" Not "Who's this for?" or "Who is this in reference to?".
  /\bwho(?:'s|se| is| was) (?:this|that)(?: (?:calling|speaking|please|again))?\s*(?:[?.!,]|$)/,
  // "Who's calling?", "Who is speaking?", "Who's on the line?", and the transcriber's "Whose calling?".
  /\bwho(?:'s|se| is) (?:calling|speaking|on the (?:line|phone))\b/,
  // "Who may I say is calling?", "Who should I tell them is calling?"
  /\bwho (?:may|can|should|shall) i (?:say|tell (?:them|him|her)) (?:is )?(?:calling|this is)\b/,
  // "Who am I speaking with?", "Whom am I speaking with?", "Who are we talking to?"
  /\bwhom? (?:am i|are we) (?:speaking|talking) (?:to|with)\b/,
  // "Who do I have on the line?" Not "Who do I have to thank for this?".
  /\bwho do i have (?:on the (?:line|phone)|here)\b|\bwho do i have\s*\?/,
  // "Who are you?", "Who're you?", "Who are you with?", "Who are you calling for?". Not "Who are you calling?" or "Who
  // are you looking for?": those ask whom Bob wants.
  /\bwho(?:'re| are) you(?: with| calling (?:for|on behalf of)| again)?\s*(?:[?.!,]|$)/,
  // "Who this?", and "Who is it?" on its own. Not "Who is it you're trying to reach?".
  /\bwho this\s*(?:[?.!,]|$)/,
  /\bwho(?:'s| is) it\s*(?:[?.!]|$)/,
  // "Sorry, who?", "Who?"
  /^(?:(?:sorry|i'm sorry|excuse me|uh|um|hmm|wait),?\s+)*who\s*\?+$/,
  // "What's your name?", "Can I get your name?", "May I have your name?", "And your name is?"
  /\b(?:what(?:'s| is| was)|(?:may|can|could) i (?:have|get|ask|take)) your name\b/,
  /\band your name\b|\byour name is\s*\??\s*$/,
  // "Your name, please?" at the end of the line.
  /\byour name,? ?(?:please)?\s*\?*$/,
  // "And you are?"
  /\band you are\s*\?/,
  // "Who did you say you were?", "What did you say your name was?"
  /\bwho did you say (?:you (?:were|are)|this (?:is|was)|(?:was|is) calling)\b/,
  /\bwhat did you say your name (?:was|is)\b/,
  // "Where are you calling from?", "What company are you with?", "What company is this?"
  /\bwhere are you calling from\b/,
  /\bwhat (?:company|business|office|agency|firm) (?:are you (?:with|from|calling from)|is this|is calling)\b/,
];

/** BOB_CALL_FIXES_ENABLED: the line explicitly asks who is calling or for Bob's name. */
export function asksWhoIsCalling(text: string): boolean {
  const said = spoken(text);
  return said.length > 0 && WHO_IS_CALLING.some((pattern) => pattern.test(said));
}

/**
 * Words about who or what Bob is: a who or name question the classifier could not place, an ask whether he is an AI or
 * a person, or whether he is someone ("Is this Alex?"). Such a line gets no "they did not ask" note.
 */
const ABOUT_WHO = /\b(?:who|whom|whose|who's|who're|name|names|company|assistant|ai|a\.i|bot|robot|machine|computer|automated|recording|human|person|real)\b/;
const IS_THIS_SOMEONE = /\b(?:is (?:this|that|it)|are you)\s+\S+(?:\s+\S+)?\s*\?\s*$/;

/** A first turn's note when they asked: the self-ID line goes first. */
export const WHO_ASKED_NOTE =
  "They asked who is calling, so answer that first with the exact line your instructions give for it, then the reason.";

/** A first turn's note when their line was plainly about something else: no name, and no one Bob calls for. */
export const NOT_ASKED_NOTE =
  "They did not ask who is calling or for your name, so do not offer your name or who you are calling for. If they ask whether you are an AI, a bot, a recording, or a person, still answer with the exact line for it.";

/**
 * The note for a no-intro call's first turn, on `line`, what they said when they picked up. They asked: WHO_ASKED_NOTE.
 * Their words are plainly about something else, such as a greeting: NOT_ASKED_NOTE. No words, or words about who or what
 * Bob is that the classifier cannot place: null, and the prompt decides.
 */
export function selfIdNote(line: string | null): string | null {
  const said = spoken(line ?? "");
  if (!said) return null;
  if (asksWhoIsCalling(said)) return WHO_ASKED_NOTE;
  if (ABOUT_WHO.test(said) || IS_THIS_SOMEONE.test(said)) return null;
  return NOT_ASKED_NOTE;
}

/** The classifier is English: a call with no language hint, or an English one. */
export function englishHint(languageHint: string | null | undefined): boolean {
  return !languageHint || /^en(?:[-_]|$)/i.test(languageHint);
}
