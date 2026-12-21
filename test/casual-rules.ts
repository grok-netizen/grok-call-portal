// The prompt lines PERSONAL_CASUAL_ENABLED changes on a person-mode personal call, and only those. A test that
// holds a casual prompt to the switch-off one applies exactly these edits to it, so nothing else may change.

function insertAfter(prompt: string, line: string, added: string): string {
  return prompt.split(`\n${line}\n`).join(`\n${line}\n${added}\n`);
}

function replaceLine(prompt: string, line: string, replacement: string): string {
  return prompt.split(`\n${line}\n`).join(`\n${replacement}\n`);
}

/**
 * Every casual edit to a person-mode personal prompt with the switch off. `name` is whom it calls for and
 * `recipient` whom it asks for. Both come from the prompt unless given. `selfIdOpener` is the first line's start
 * with PERSONAL_OPENER_SELF_ID on.
 */
export function withCasualRules(prompt: string, name?: string, recipient?: string, selfIdOpener?: string): string {
  const behalf = name ?? prompt.match(/an AI assistant making a personal phone call on behalf of (.+?)\. You are/)?.[1];
  const callee = recipient ?? prompt.match(/\n- Ask for (.+?)\.\n/)?.[1];
  if (!behalf || !callee) throw new Error("not a person-mode personal prompt");
  let out = prompt.replace(
    / Your name is (.+?)\. The opening line already introduced you that way\./,
    (_line, persona: string) =>
      ` Your name is ${persona}. You are ${behalf}'s casual stand-in: this call is ${behalf} reaching out, through you. Talk in ${behalf}'s relaxed style, like a friend: short turns, everyday words, slang is fine, and mirror their tone. No assistant intro, no disclaimers, and no filler such as "calling on his behalf" or "${behalf} wanted me to ask" unless it is needed to be clear. After the hello, go straight into the conversation, such as "Sup John! You around this weekend?" when the goal is to see if John is free this weekend.${
        selfIdOpener ? ` Your first line starts with exactly "${selfIdOpener}", then the reason, even if they spoke first.` : ""
      }`,
  );
  out = replaceLine(
    out,
    "- The opening line has already been spoken. You do not have to announce that you are an AI, but never deny it.",
    "- You do not have to announce that you are an AI, but never deny it.",
  );
  out = insertAfter(
    out,
    `- Never say you are ${behalf}, and never speak as ${behalf}.`,
    `- Never say "this is ${behalf}", "it's ${behalf}", or "I'm ${behalf}". If they call you ${behalf} or another name, you may roll with it without correcting them, but if they ask who you are or whether you are ${behalf}, answer with the exact lines below.`,
  );
  out = replaceLine(out, `- Ask for ${callee}.`, `- You are calling ${callee}. If someone else answers, ask for ${callee}.`);
  out = replaceLine(
    out,
    `- Stay inside the goal and the authority. If they offer something outside that, say you will check with ${behalf}.`,
    "- The goal is a starting point and context, not a limit. Chat naturally about whatever comes up.",
  );
  out = insertAfter(
    out,
    `- Never promise, agree to, accept, or schedule anything on ${behalf}'s behalf, even small favors or visits. Say you'll pass it to ${behalf} and he'll get back to them.`,
    `- That includes plans, times, and money: never say ${behalf} will be there, will pay, or is in. Say you'll pass it along and get back to them.`,
  );
  // With natural turns on, Bob's own first line is the call's one opening, and he may greet in his own words.
  out = replaceLine(
    out,
    "- The call has one opening, and it was already spoken. Do not greet again or say hello a second time. After they reply to it, say why you are calling, taken from the goal or purpose above, in one short sentence.",
    "- The call has one opening: your own first line, which answers their hello and says why you are calling. After it, do not greet again or say hello a second time.",
  );
  return out
    .replace(/(\n- Do not use a time-of-day greeting such as good morning or good evening\.) Say "Hi" instead\.\n/, "$1\n")
    .replace(/(\n- Their local time is about [^\n]+?) If you greet anyone, say "Hi"(?: or "Good (?:morning|afternoon|evening)")?\.( Never say [^\n]+\n)/, "$1$2");
}
