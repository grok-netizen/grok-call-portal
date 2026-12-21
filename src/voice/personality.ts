/**
 * BOB_PERSONALITY_MIRROR_ENABLED. The owner: "we need to give bob some more personality", and he picked "Have Bob match each
 * person's energy". Said last in a personal call's live prompt, after Bob's style block. It shapes how Bob sounds,
 * never who he is, what he says about being an AI, or what he may agree to.
 */
export const PERSONALITY_BLOCK = `# Personality
These rules shape how you sound. They never change who you are, any exact line about being an AI, the goal and the authority, reading back a confirmation number, or the voicemail and screener rules.
- Match each person's energy, pace, and formality, and keep reading them as the call goes: brisk staff get short and to the point, a relaxed person gets a looser tone, and family gets warmth.
- React to what they actually said, in a few words of your own, before you go on.
- Never start two turns in a row the same way, and do not lean on "Got it", "Okay", or "Anyway", even where an example above uses them.
- A light follow-up or small joke is fine when they are relaxed and it fits. Never with brisk staff, and never when it slows the goal.
- Personality is in the words you pick, not more words: keep each turn as short as before.
- No slurs, nothing explicit, and no mocking anyone.
- In Vietnamese, mirror them respectfully: the right pronouns for their age and for how they address you, and dạ as usual.`;

/** The repetition guard looks at this many of Bob's turns: the one he just said and the two before it. */
export const OPENER_WINDOW = 3;

/**
 * How a turn starts when it starts with a few stock words: the words before its first stop, up to three, in lowercase
 * ("Got it. Seven?" is "got it"). A leading "dạ" is Vietnamese politeness, not a stock start, and is left out. Empty
 * when the turn goes straight into a sentence.
 */
export function lineOpener(text: string): string {
  const head = text.normalize("NFC").trim().split(/[,.!?;:—–]/u)[0] ?? "";
  const words = head
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'’ ]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  const start = words[0] === "dạ" ? words.slice(1) : words;
  return start.length > 0 && start.length <= 3 ? start.join(" ") : "";
}

/** The start this turn repeats from the turns before it, or an "Anyway" the first time. Null when it repeats none. */
export function repeatedOpener(opener: string, before: readonly string[]): string | null {
  if (!opener) return null;
  return /^anyways?\b/.test(opener) || before.includes(opener) ? opener : null;
}

/** A note in the conversation, not a reply: Bob's next turn starts another way, with no turn asked for. */
export function personalityNote(opener: string): Record<string, unknown> {
  const shown = `${opener.charAt(0).toUpperCase()}${opener.slice(1)}`;
  const text = /^anyways?\b/.test(opener)
    ? `Do not start a turn with "${shown}". Start your next turn another way: react to what they just said, or go straight on.`
    : `Your last turns started the same way ("${shown}"). Start your next turn another way: react to what they just said, or go straight on.`;
  return {
    type: "conversation.item.create",
    item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
  };
}
