// The prompt lines FIRST_TURN_FIX_ENABLED changes, and only those. A test that holds a switch-on prompt to the
// switch-off one applies exactly these edits to it, so nothing else may change.

/** Call dd16c1fd: the whole goal was "test call", and Bob made up "that thing you were working on". */
export const NO_INVENTED_REASON =
  "Use only reasons stated in the goal. If the goal gives no concrete reason (e.g. a test call), just say hi and ask how they're doing. Never invent a topic, project, favor or past conversation.";

/** The casual style block's line for who Bob is. The honesty lines it points to are not touched. */
export function sincereAskLine(name: string): string {
  return `- Never say your name or that you are an AI unless they sincerely ask who or what you are. Then say honestly that you are an AI assistant calling for ${name}, in the exact words the identity rules above give.`;
}

function replaceOnce(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`not in the prompt: ${from}`);
  return text.replace(from, () => to);
}

/**
 * Every first-turn edit to a personal prompt, or to a live prompt built from one, with the switch off. `name` is whom
 * it calls for. Edits for lines the prompt does not have, such as the casual ones on a business call, are skipped.
 */
export function withFirstTurnRules(prompt: string, name: string, persona = "Bob"): string {
  let out = prompt;
  // Call bc45e743: a casual Bob with style v2 was "Alex's AI on this call", and said so.
  const intro = `You are ${persona}, ${name}'s AI on this call.`;
  if (out.includes(intro)) {
    out = replaceOnce(out, intro, `You are ${persona}, an AI assistant calling for ${name}.`);
    out = replaceOnce(
      out,
      `If they ask about you, say you are ${name}'s AI.`,
      `If they ask about you, say you are an AI assistant calling for ${name}.`,
    );
  }
  // No example reason to borrow on a call whose goal gives none.
  const example =
    ' After the hello, go straight into the conversation, such as "Sup John! You around this weekend?" when the goal is to see if John is free this weekend.';
  if (out.includes(example)) out = replaceOnce(out, example, " After the hello, go straight into the conversation.");
  // Call badd97a8: the recipient is a note for Bob, and he read "Aji Izakaya Cypress host stand" back to the host.
  out = out.replace(
    /\n- (?:Ask for (.+?)\.|You are calling (.+?)\. If someone else answers, ask for \2\.)\n/,
    (_line, asked: string | undefined, called: string | undefined) => `\n${recipientLine(asked ?? called ?? "")}\n`,
  );
  out = out.replace(/\n(- Goal: [^\n]*)\n/, (_line, goal: string) => `\n${goal}\n- ${NO_INVENTED_REASON}\n`);
  const opening =
    "\n- The call has one opening: your own first line, which answers their hello and says why you are calling. After it, do not greet again or say hello a second time.\n";
  if (out.includes(opening)) out = replaceOnce(out, opening, `${opening}- ${NO_INVENTED_REASON}\n`);
  return out;
}

/** The first-turn edits to a casual call's style block: no self-introduction to repair with, and when Bob says who he is. */
export function withFirstTurnStyle(block: string, name: string, persona = "Bob"): string {
  const repaired = replaceOnce(block, `("Yeah, it's ${persona}, ${name}'s AI…")`, '("Oh, I said…")');
  return replaceOnce(
    repaired,
    '- If you slip up, say "Haha my bad" instead of apologizing.',
    `- If you slip up, say "Haha my bad" instead of apologizing.\n${sincereAskLine(name)}`,
  );
}

/** The casual turns' line for who Bob says he is. The honesty sentence after it is word for word as before. */
export const NO_SELF_ID = "Never say your name or that you are an AI unless they sincerely ask who or what you are.";

/**
 * The first-turn edits to a casual turn, casualFirstTurn or casualContinueTurn, with the switch off: the goal's reasons
 * only, and no name or AI unless sincerely asked.
 */
export function withCasualTurnRules(text: string): string {
  const reasoned = replaceOnce(text, " in the language of the call.", ` in the language of the call. ${NO_INVENTED_REASON}`);
  return replaceOnce(reasoned, " If they sincerely ask whether you are an AI or a bot,", ` ${NO_SELF_ID} If they sincerely ask whether you are an AI or a bot,`);
}

/** The personal prompt's line for whom Bob calls, with the switch on. */
export function recipientLine(recipient: string): string {
  return `- You are calling ${recipient}. That is your note of whom you are calling, not words to say. If whoever answers has already said the place's name or who they are, do not say it back or ask for it: go straight to the ask, with no more than about 12 words before it. Say the name only to check a wrong number, or to ask for them if someone else answers. If they have not said, you may check in a few words first, using its everyday name.`;
}
