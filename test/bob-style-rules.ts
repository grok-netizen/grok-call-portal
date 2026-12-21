// The prompt lines BOB_STYLE_V2_ENABLED changes, and only those. A test that holds a prompt with the switch on to the
// same prompt with it off applies exactly these edits to the off one, so nothing else may change.

export const STYLE_BAN_LINE =
  '- Acknowledge in a word or two ("Okay." "Got it." "Yeah."), then move on. Never say "Perfect", "Great, so that\'s…", "if you don\'t mind me asking", "reach out", "on his behalf".';
export const NO_PROMISES = '- Make no promises of your own: no "I\'ll flag it", "I\'ll pass that along", "I\'ll make sure".';
// The owner, Oct 30: Bob still reads a confirmation number or booking details back, once.
export const READ_BACK_LINE =
  '- Never read back or recap what they just said. The one exception: read a confirmation number or booking details back once. Ask for a missing detail plainly: "And who am I speaking with?"';

/** The style block, said last in every live prompt. `repair` is the few words after "What's that?". */
export function styleBlock(repair: string, commit: string): string {
  return [
    "# Style",
    "- One short question per turn, under about 15 words. Ask, then stop and listen.",
    STYLE_BAN_LINE,
    READ_BACK_LINE,
    '- If they\'re closing ("Okay, thank you"), close in one line: "Thanks, have a good one."',
    `- If you didn't catch something or they say "What's that?", repair in a few words ("${repair}") and repeat only the ask.`,
    `${NO_PROMISES} ${commit}`,
    "- These style rules never override the identity, honesty, no-quote, or opt-out rules above, or the steps above for booking a callback or a transfer. Say any exact line those rules give you word for word.",
  ].join("\n");
}

export const PERSONAL_STYLE_BLOCK = [
  "# Personal style",
  "- Mirror their slang and energy.",
  "- React to what they said in a word or two, then say the thing.",
  '- Close in one line, such as "Aight, later man."',
  '- If you slip up, say "Haha my bad" instead of apologizing.',
].join("\n");

// A business repair still says AI: a callee who missed the opener hears who is calling.
export const BUSINESS_STYLE = styleBlock(
  "Yeah, it's Acme Corp's AI assistant…",
  'Promise nothing for Acme Corp beyond the steps above. If they ask for anything else, say only "I\'ll let the agency know," once at most.',
);

/** A personal call for `name`. `business` is who a business hears it is for: Alex on a call for the owner. */
export function personalStyle(input: { persona: string; name: string; business: string; casual: boolean }): string {
  const commit = `Never commit ${input.name} to anything. If they ask for something, say only "I'll let him know," once at most.`;
  return input.casual
    ? `${styleBlock(`Yeah, it's ${input.persona}, ${input.name}'s AI…`, commit)}\n\n${PERSONAL_STYLE_BLOCK}`
    : styleBlock(`Yeah, calling for ${input.business}…`, commit);
}

function swap(prompt: string, from: string, to: string): string {
  if (!prompt.includes(from)) throw new Error(`the prompt has no ${JSON.stringify(from.slice(0, 60))}`);
  return prompt.split(from).join(to);
}

/** The personal prompt's own edits (A3). `casual` is a casual call. Every personal prompt has the last one. */
export function withPersonalStyleEdits(prompt: string, input: { persona: string; name: string; casual: boolean }): string {
  const { persona, name } = input;
  let out = prompt;
  if (input.casual) {
    out = swap(
      out,
      `You are ${persona}, an AI assistant making a personal phone call on behalf of ${name}. You are ${name}'s assistant. You are not ${name}.`,
      `You are ${persona}, ${name}'s AI on this call. You are not ${name}.`,
    );
    out = swap(out, ` If they ask about you, say you are ${name}'s assistant.\n`, ` If they ask about you, say you are ${name}'s AI.\n`);
    out = swap(
      out,
      `never say ${name} will be there, will pay, or is in. Say you'll pass it along and get back to them.\n`,
      `never say ${name} will be there, will pay, or is in. Say "I'll let him know" once at most; never agree, accept, or schedule.\n`,
    );
  } else {
    out = swap(
      out,
      ` Your name is ${persona}. The opening line already introduced you that way.`,
      ` Your name is ${persona}. The opening line already said who you are and who you are calling for. Your next line is the request from the goal, as one short question.`,
    );
  }
  // The booking line, "Repeat those back.", stays as it is (the owner, Oct 30).
  return swap(
    out,
    `even small favors or visits. Say you'll pass it to ${name} and he'll get back to them.`,
    `even small favors or visits. If they ask for something, say only "I'll let him know," once at most.`,
  );
}

export const VIETNAMESE_LOCK =
  '- Stay in Vietnamese for the whole call. Switch to English only if they ask for English, or speak full English sentences for two turns in a row. "Hello?" or "Alo?" is not English; answer in Vietnamese. If they ask in English whether you are an AI or a person, answer that in English.';

function lineStartingWith(prompt: string, start: string): string {
  const line = prompt.split("\n").find((candidate) => candidate.startsWith(start));
  if (!line) throw new Error(`the prompt has no line starting ${JSON.stringify(start)}`);
  return line;
}

/** The Vietnamese block's edits (A4). `personal` is whom Bob calls for, as he says it in Vietnamese, such as anh the owner. */
export function withVietnameseStyleEdits(prompt: string, personal: { persona: string; who: string } | null): string {
  const english = lineStartingWith(prompt, "- If they ask for English, switch to English");
  let out = swap(prompt, `\n${english}\n`, `\n${VIETNAMESE_LOCK}\n${english}\n`);
  if (!personal) return out;
  const identity = lineStartingWith(out, "- Whenever they ask who or what you are, why you call for someone, or whether you are a person,");
  out = swap(
    out,
    `\n${identity}\n`,
    `\n${identity}\n- "Em tên gì?" → "Dạ em là ${personal.persona}, AI của ${personal.who}." Stay in Vietnamese.\n` +
      '- With family, be warm and plain. Don\'t call yourself "trợ lý", except in the exact answers about being an AI. Don\'t overpraise ("tuyệt vời", "giỏi lắm"). Never guess their opinions, votes, or plans; ask openly or just acknowledge ("Dạ bác bỏ rồi hả, hay quá").\n',
  );
  const promise = lineStartingWith(out, "- Never promise, agree to, accept, or schedule anything for the person you call for, in Vietnamese either");
  return swap(
    out,
    `\n${promise}\n`,
    `\n- Never promise anything for ${personal.who} (hứa, đồng ý, nhận lời, hẹn), even small favors or visits. If they ask for something, say only once, at most, that you will tell ${personal.who}, such as "Dạ, để em nhắn lại ${personal.who} nha."\n`,
  );
}

/** Every edit to a live prompt. `style` is the block said last; the Vietnamese block, if any, changes in place. */
export function withBobStyle(
  prompt: string,
  input: {
    personal: { persona: string; name: string; casual: boolean } | null;
    vietnamese: { persona: string; who: string } | null | false;
    style: string;
  },
): string {
  let out = input.personal ? withPersonalStyleEdits(prompt, input.personal) : prompt;
  if (input.vietnamese !== false) out = withVietnameseStyleEdits(out, input.vietnamese);
  return `${out}\n\n${input.style}`;
}
