import { HUMAN_STYLE_BLOCK, PERSONAL_HUMAN_STYLE_BLOCK } from "./human-style.js";

// BOB_HUMAN_ENABLED, follow-up 9d. xAI's advice for Grok Voice 3.0 is shorter instructions, without the workarounds
// written for older models. Under BOB_HUMAN_ENABLED only, the live prompt drops the lines below: each asks the model for
// something the call itself now does (the server cuts Bob off when they talk over him, holds his reply while their turn
// sounds unfinished, and, with BOB_HUMAN_ENABLED, plays the filler when a reply is slow), or says again a rule another
// line keeps. Nothing about who Bob is, being an AI, the disclosure, opt-outs, the honesty rule, the hidden context,
// money, the law, untrusted data, read-backs, end_call, or the goodbye is touched. Off, every prompt is as it was.

export interface TrimmedLine {
  /** The line exactly as it is in the prompt. */
  line: string;
  /** What it becomes: nothing, or the part of it that stays. */
  becomes: string | null;
  why: string;
}

const KEEP_SHORT = "- Keep each turn to one or two short sentences.";

/** The human-style block's filler line, in its lead and its personal wording. */
function fillerLines(): string[] {
  return [HUMAN_STYLE_BLOCK, PERSONAL_HUMAN_STYLE_BLOCK].flatMap((block) =>
    block.split("\n").filter((line) => line.startsWith("- Before a tool call that may take a moment")),
  );
}

/** Every line BOB_HUMAN_ENABLED trims, and why. The PR body lists these. */
export function trimmedLines(): TrimmedLine[] {
  return [
    {
      line: "- If the other person keeps talking, stop and listen. Do not talk over them.",
      becomes: null,
      why: "The model cannot stop itself mid-reply: when they talk over Bob, xAI's turn detection and the call's barge-in cut his audio. A pipeline-era workaround.",
    },
    {
      line: '- An answer that trails off, or ends on a number, "and", or "um", may not be finished. Wait for the rest before you reply.',
      becomes: null,
      why: "The model cannot wait: xAI's turn detection asks it for a reply when their turn ends, and the call itself holds that reply while the turn sounds unfinished (natural turns' unfinished hold).",
    },
    ...[...new Set(fillerLines())].map((line) => ({
      line,
      becomes: null,
      why: 'With BOB_HUMAN_ENABLED the call plays the filler itself when a reply is slow (rule 3), and the human block tells Bob not to open with a stall such as "one sec": this line asked for the opposite.',
    })),
    {
      line: "- Keep each turn to one or two short sentences. Stop when they start speaking.",
      becomes: KEEP_SHORT,
      why: '"Stop when they start speaking" is the barge-in\'s job, as above. The first sentence stays.',
    },
    {
      line: KEEP_SHORT,
      becomes: null,
      why: "Said twice: the natural-turns block repeats a rule the hard rules already give (and the human block says most replies are one short sentence). Only a repeat is dropped; the first stays.",
    },
  ];
}

/**
 * BOB_HUMAN_ENABLED: the prompt without the lines above. A line goes only where it is exactly as written, and "Keep
 * each turn to one or two short sentences." only as a repeat: the first line that says it stays.
 */
export function trimOldModelLines(instructions: string): string {
  const trims = trimmedLines();
  const out: string[] = [];
  let keptShort = false;
  for (const line of instructions.split("\n")) {
    const trim = trims.find((entry) => entry.line === line && entry.line !== KEEP_SHORT);
    const now = trim ? trim.becomes : line;
    if (now == null) continue;
    if (now === KEEP_SHORT && keptShort) continue;
    if (now.startsWith(KEEP_SHORT)) keptShort = true;
    out.push(now);
  }
  return out.join("\n");
}
