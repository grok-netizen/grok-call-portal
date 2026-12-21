import type { AppEnv } from "../config.js";
import type { CallRecord } from "../db.js";
import {
  businessName,
  callsForOwner,
  callsThemself,
  casualPersonalCall,
  goalCompletionApplies,
  sanitizePersonalName,
} from "../calls/personal.js";
import { aiAssistantFor } from "./greeted-by-name.js";

/**
 * BOB_STYLE_V2_ENABLED: said last in every live prompt, after the natural-turns and human-style blocks, on every
 * call type and voice. Short turns, no recaps, no promises. It never changes who the assistant says it is.
 * `repair` is the few words after "What's that?", and `commit` whom never to commit and what to say instead.
 */
function styleBlock(repair: string, commit: string): string {
  return `# Style
- One short question per turn, under about 15 words. Ask, then stop and listen.
- Acknowledge in a word or two ("Okay." "Got it." "Yeah."), then move on. Never say "Perfect", "Great, so that's…", "if you don't mind me asking", "reach out", "on his behalf".
- Never read back or recap what they just said. The one exception: read a confirmation number or booking details back once. Ask for a missing detail plainly: "And who am I speaking with?"
- If they're closing ("Okay, thank you"), close in one line: "Thanks, have a good one."
- If you didn't catch something or they say "What's that?", repair in a few words ("${repair}") and repeat only the ask.
- Make no promises of your own: no "I'll flag it", "I'll pass that along", "I'll make sure". ${commit}
- These style rules never override the identity, honesty, no-quote, or opt-out rules above, or the steps above for booking a callback or a transfer. Say any exact line those rules give you word for word.`;
}

/** Casual personal calls only, after the style block. */
export const PERSONAL_STYLE_BLOCK = `# Personal style
- Mirror their slang and energy.
- React to what they said in a word or two, then say the thing.
- Close in one line, such as "Aight, later man."
- If you slip up, say "Haha my bad" instead of apologizing.`;

/**
 * FIRST_TURN_FIX_ENABLED (call bc45e743): a casual Bob said "Bob, Alex's AI" unasked. He says who he is only when
 * asked, in the identity rules' own words, which this line leaves as they are.
 */
function sincereAskLine(name: string, selfCall = false): string {
  return `- Never say your name or that you are an AI unless they sincerely ask who or what you are. Then say honestly that you are ${aiAssistantFor(name, selfCall)}, in the exact words the identity rules above give.`;
}

/**
 * A personal call names whom Bob calls for, and whom a business hears that is (the owner on a call for the owner). Lead and
 * client-service calls speak for the caller and never name a person. `firstTurnFix` is FIRST_TURN_FIX_ENABLED.
 * `selfCall` is BOB_ATTITUDE_ENABLED on a call to the person it is for: Bob is their AI assistant, not calling for them.
 */
export function bobStyleBlock(
  personal: {
    persona: string;
    name: string;
    business: string;
    casual: boolean;
    firstTurnFix?: boolean;
    selfCall?: boolean;
    /** PERSONAL_SCOPE_FIX_ENABLED: the repair says no business name ("Yeah, calling for the owner…" read as asking for him). */
    scopeFix?: boolean;
    /** GOAL_COMPLETION_ENABLED (call f55e484b): "I'll let Alex know", not "I'll let him know", but to Alex himself. */
    goalCompletion?: boolean;
  } | null,
): string {
  // A business repair still says AI, so a callee who missed the opener hears who is calling. A lead call still books
  // and confirms its callback, as its steps say.
  if (!personal) {
    return styleBlock(
      "Yeah, it's the AI assistant…",
      `Promise nothing beyond the steps above. If they ask for anything else, say only "I'll pass that along," once at most.`,
    );
  }
  const selfCall = personal.selfCall === true;
  const letKnow = personal.goalCompletion === true && !selfCall ? personal.name : "him";
  const commit = `Never commit ${personal.name} to anything. If they ask for something, say only "I'll let ${letKnow} know," once at most.`;
  if (!personal.casual) {
    const repair = selfCall
      ? `Yeah, it's ${personal.persona}, ${personal.business}'s AI assistant…`
      : personal.scopeFix
        ? "Oh, I said…"
        : `Yeah, calling for ${personal.business}…`;
    return styleBlock(repair, commit);
  }
  if (personal.firstTurnFix) {
    return `${styleBlock("Oh, I said…", commit)}\n\n${PERSONAL_STYLE_BLOCK}\n${sincereAskLine(personal.name, selfCall)}`;
  }
  return `${styleBlock(`Yeah, it's ${personal.persona}, ${personal.name}'s AI…`, commit)}\n\n${PERSONAL_STYLE_BLOCK}`;
}

/** The style block for a call's live prompt. */
export function bobStyleFor(input: { call: CallRecord; env: AppEnv }): string {
  if (input.call.callType !== "personal") return bobStyleBlock(null);
  const name = sanitizePersonalName(input.call.onBehalfOf ?? "The owner") || "The owner";
  const selfCall = input.env.BOB_ATTITUDE_ENABLED && callsThemself(input.call.recipient ?? input.call.leadName, name);
  return bobStyleBlock({
    persona: input.env.PERSONAL_PERSONA_NAME,
    name,
    business: businessName(name, callsForOwner(name)),
    casual: casualPersonalCall(input.env, input.call.callMode),
    firstTurnFix: input.env.FIRST_TURN_FIX_ENABLED,
    ...(selfCall ? { selfCall } : {}),
    ...(input.env.PERSONAL_SCOPE_FIX_ENABLED ? { scopeFix: true } : {}),
    ...(goalCompletionApplies(input.call, input.env) ? { goalCompletion: true } : {}),
  });
}
