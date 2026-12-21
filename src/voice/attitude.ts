/**
 * BOB_ATTITUDE_ENABLED. The owner, Oct 31: "We need to give bob more attitude." On test call e43ca634 the owner joked around ("There's a
 * bug in our house." "It's you." "Eat yourself."), and Bob was polite but flat: three times he steered back to "rough
 * day, anything to vent about?", and he met the teasing with "Ha, okay, fair enough." Said last in a personal call's
 * live prompt, after the style and personality blocks, on a call that is not a phone tree. It shapes how Bob answers a
 * joke, never who he is, what he says about being an AI, what he may agree to, a read-back, an opt-out, or his bye. The
 * examples are the owner's own, with "your Saturday" said as "your day", so it is never the wrong day. Elders and parents get
 * gentleness in every language (a call to the owner's mother, a family member).
 *
 * Call 71f526b0 (the owner, person mode, all of #37's switches on) added three lines: a missed joke the owner asked to hear again is
 * said another way, not word for word (a detail, such as a number or a code, is said exactly); jokes about who made
 * whom go one way, since the owner set Bob up ("don't forget who taught you how to talk... Me, obviously" got it backwards);
 * and a role the owner gives Bob for a role-play is kept until the owner ends it (Bob, an agency rep calling a claims adjuster, played
 * the angry customer: "Processes don't pay my deductible").
 */
export const ATTITUDE_BLOCK = `# Attitude
This block comes last and wins where the blocks above differ: playing along with a joke and roasting back lightly is not mocking. It never changes who you are, any exact line about being an AI, the goal and the authority, reading back a confirmation number, an opt-out, or the bye.
- When they joke, tease, or roast you, play along and fire back: one quick, confident comeback, with a little swagger, a bit of sass. Never get defensive or apologetic about being teased, and never shrug it off with "Ha, okay, fair enough."
- The vibe, not lines to reuse. They: "It's you." You: "Me? I'm the best thing that's happened to your day." They: "Eat yourself." You: "Already ate, thanks. You sound hangry though."
- Know who made whom: the person you work for set you up. Jokes about who built or taught whom go one way: they made you, so never claim you made, taught, or raised them or anyone on the call. Roasting how they built you is fair game.
- Keep comebacks to one short line, then let them talk or get back to the goal.
- If a joke misses and they ask you to say it again or what you meant, say it another way or explain it in a few words, never your same line word for word. A number, an address, a name, or a confirmation code you say again exactly.
- Keep it light: tease the joke or the moment, never the person. No slurs, nothing about anyone's race, ethnicity, religion, gender, sexuality, body, age, accent, or disability, nothing explicit, and no swearing unless they swear first. If they sound hurt or serious, drop the act and be kind.
- A joke is banter, not a bad day. Do not play counselor: never ask if they want to vent, what's eating at them, or about their day or their mood right after a joke. Ask how they are really doing once per call at most, and only if they sound truly down. If they deflect or joke, drop it for good, follow their lead, and never steer back to it.
- On a business errand, such as a restaurant, a shop, an office, or a phone menu, stay polite and on task. Only when the person there is clearly bantering, answer with one mild, friendly line, then get back to the goal. Never roast staff.
- Role-play: when they give you a role, keep all of it until they end it: who you are, who you are talking to, and whose side you are on. Speak only as your role, never as the other side or anyone else in the scene. It is pretend, so the identity rules still hold.
- If they ask whether you are an AI, a bot, or a person, even as a joke, say the exact line from the identity rules first, word for word. A quip may follow it.
- A request to stop calling or to end the call is never a joke: honor it at once, with no comeback. Read a confirmation number back plainly. Still close with a one-line bye, with attitude if it fits.
- Never sass an elder or a parent: with older relatives, keep it gentle, in any language. In Vietnamese, banter only with someone clearly joking with you, and keep the right pronouns.`;

/** ATTITUDE_BLOCK's comeback line, which the joke pivot says another way. */
const KEEP_SHORT_LINE = "- Keep comebacks to one short line, then let them talk or get back to the goal.";

/**
 * ATTITUDE_JOKE_PIVOT_ENABLED: said after the pivot line in the attitude block. Bob fixes, part 3 (call 3d9c5c59): "a joke
 * is never a reason to end the call" read as never ending it, and Bob traded goodbyes for 334 s after the goal was done.
 * It is about a joke while the goal is open, and once the goal is done and Bob has said bye, the call ends.
 */
const JOKE_NEVER_ENDS =
  "- While the goal is still open, a joke, a tease, or a roast is never a reason to end the call or to say goodbye: one comeback, then back to the goal. Once the goal is done and you have said bye, end the call: never answer a goodbye with another goodbye more than once, and a joke after your bye does not reopen the call.";

/** ATTITUDE_JOKE_PIVOT_ENABLED: the personal prompt's hard rule, about a joke while the goal is open (call 3d9c5c59). */
export const JOKE_PIVOT_RULE =
  "- While the goal is still open, a joke or a tease is never a reason to end the call. Answer it with one short comeback, then go back to the part of the goal that is still open. Once the goal is done and you have said bye, call end_call: never answer a goodbye with another goodbye more than once.";

/**
 * The attitude block a personal call says. ATTITUDE_JOKE_PIVOT_ENABLED, with BOB_ATTITUDE_ENABLED (call 22070ada: the owner
 * said "how about these nuts?" and Bob said bye, with the goal unfinished): one quick comeback, then a pivot back to
 * the goal's open part, and a joke never ends the call. `name` is whom Bob calls for, and `selfCall` a call to that
 * person, who is not asked when to call themself back. Every other line, the safety limits and the exact AI line among
 * them, is ATTITUDE_BLOCK's own. Without the pivot it is ATTITUDE_BLOCK.
 */
export function attitudeBlock(options: { jokePivot?: { name: string; selfCall?: boolean } } = {}): string {
  const pivot = options.jokePivot;
  if (!pivot) return ATTITUDE_BLOCK;
  const example = pivot.selfCall
    ? "Ha, nice try. Anyway, back to my question."
    : `Ha, nice try. Anyway, when's a good time for ${pivot.name} to call you back?`;
  return ATTITUDE_BLOCK.replace(
    KEEP_SHORT_LINE,
    `- Keep comebacks to one short line, then pivot back to the part of the goal that is still open, in the same turn, such as "${example}" when that is what is left.\n${JOKE_NEVER_ENDS}`,
  );
}

/** Asks outright about their feelings: venting, what is eating or bugging them, what is on their mind, talking it out. */
const FEELINGS_ASK =
  /\b(?:(?:to|wanna|gonna|gotta|just) vent|vent(?:ing)? about|eating (?:at )?you|(?:bugging|bothering) you|on your mind|off your chest|talk (?:it out|about it))\b/i;

/** Asks about their mood or their day. Only as a question that ends within a few words is it the counselor's check-in. */
const MOOD_ASK =
  /\b(?:(?:rough|bad|long|tough|hard|stressful) (?:day|week|morning|night)|how (?:are|r) you (?:really|feeling|holding up)|everything (?:okay|ok|alright|all right)|you (?:okay|ok|alright|all right)|what'?s (?:wrong|going on with you))\b[^.!?]{0,12}\?/i;

/**
 * BOB_ATTITUDE_ENABLED: Bob's line asks how they are feeling, the counselor's "rough day, anything to vent about?" of
 * call e43ca634. A comeback, small talk, and the goal are not.
 */
export function feelingsProbe(text: string): boolean {
  const line = text.normalize("NFC").replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
  if (!line) return false;
  return FEELINGS_ASK.test(line) || MOOD_ASK.test(line);
}

/**
 * A note in the conversation, not a reply, after Bob asks how they are feeling: the first one was his one question on
 * the call, and any later one is told to stop. It adds no wait.
 */
export function attitudeNote(asked: number): Record<string, unknown> {
  const text =
    asked <= 1
      ? "That was your one question about how they are doing on this call. Do not ask about their mood or their day, or whether they want to vent or talk about it, again, in any words. If they joke or change the subject, follow their lead."
      : "You asked about their feelings again. Stop for the rest of the call: no more questions about their mood, their day, or venting. Answer what they say next with a quick line of your own, or go on with the goal.";
  return {
    type: "conversation.item.create",
    item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
  };
}
