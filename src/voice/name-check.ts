import { systemNote } from "./bob-human.js";
import { foldedName, namesIn, soundsLike } from "./names.js";

// BOB_HUMAN_ENABLED, follow-up 8c (call 1f824222). Jordan said "Sam and E's", and Bob said "M and E's" back to her, sure
// of himself. The prompt says to refer to a name he is unsure of loosely ("that place") or check it casually ("Sam and
// E's? Love that spot"), and to use her exact words once she corrects him. The call holds him to it: a name of his that
// is a few letters off one she said, or one in the goal or the notes, gets a note to say it her way; a turn of hers that
// puts a name of his right is kept word for word, and a later line that says the wrong one again gets a note too. Each
// note is a note, not a reply: none adds a wait. A name said again exactly is what 7a asks for, so nothing here clashes.

export interface NameFix {
  /** What Bob said. */
  wrong: string;
  /** What they said it is, in their words. */
  right: string;
}

/** A name of Bob's is judged a slip of one the call knows only with this many letters or more. */
export const GARBLE_MIN_LETTERS = 4;

const CORRECTING = /^(?:no+|nope|nah|actually|not)\b|\b(?:i said|it'?s called|it'?s|its|not|you mean)\b/i;

/**
 * Their turn puts right a name in Bob's last line: "No, Sam and E's", "It's Sam and E's, not M and E's", or the name
 * again, alone ("Sam and E's!"). Null when it does not.
 */
export function nameCorrection(theirs: string, bobLine: string): NameFix | null {
  const line = theirs.trim();
  const short = line.split(/\s+/).length <= 8;
  if (!short && !CORRECTING.test(line)) return null;
  // Their turn may be the name alone ("Sam."); Bob's sentence-first words are words, not names.
  const said = namesIn(line, { firstWords: true });
  const his = namesIn(bobLine);
  for (const right of said) for (const wrong of his) if (soundsLike(wrong, right)) return { wrong, right };
  return null;
}

/** The names a call knows as they are: from the goal, the notes, whom it calls, whom it calls for, and what they said. */
export class KnownNames {
  private readonly names = new Map<string, string>();
  private readonly fixes = new Map<string, string>();
  private readonly flagged = new Set<string>();

  constructor(seed: readonly (string | null | undefined)[]) {
    for (const text of seed) for (const name of namesIn(text ?? "", { firstWords: true })) this.add(name);
  }

  /** A name, and each word of it that is a name alone ("Corina Vasquez": "Corina", "Vasquez"). */
  private add(name: string): void {
    for (const part of [name, ...name.split(/\s+/u).filter((word) => /^\p{Lu}/u.test(word) && foldedName(word).length >= 3)]) {
      const key = foldedName(part);
      if (key.length >= 2 && !this.names.has(key)) this.names.set(key, part);
    }
  }

  /** One of their final turns: its names are known as they said them. */
  hear(text: string): void {
    for (const name of namesIn(text, { firstWords: true })) this.add(name);
  }

  /** They put a name right: from now on it is theirs, and Bob's version is a slip. */
  fix(fix: NameFix): void {
    this.fixes.set(foldedName(fix.wrong), fix.right);
    this.names.delete(foldedName(fix.wrong));
    this.add(fix.right);
  }

  /**
   * Bob's line: the first name in it he got wrong, against a correction of theirs ("again") or a name a few letters
   * off one the call knows ("garbled"). Each slip is noted once. Null when he said every name as it is.
   */
  check(line: string): { kind: "again" | "garbled"; said: string; right: string } | null {
    for (const said of namesIn(line)) {
      const key = foldedName(said);
      if (this.names.has(key)) continue;
      const fixed = this.fixes.get(key);
      // A slip of a few letters is judged on names of GARBLE_MIN_LETTERS or more: "Tam" and "Tan" are too close to call.
      const right = fixed ?? (key.length >= GARBLE_MIN_LETTERS ? [...this.names.values()].find((known) => soundsLike(said, known)) : undefined);
      if (!right) continue;
      const flag = `${key}>${foldedName(right)}`;
      if (this.flagged.has(flag) && !fixed) continue;
      this.flagged.add(flag);
      return { kind: fixed ? "again" : "garbled", said, right };
    }
    return null;
  }
}

/** A note when they put a name right. */
export function nameFixedNote(fix: NameFix): Record<string, unknown> {
  return systemNote(
    `They put a name right: it is ${JSON.stringify(fix.right)}, not ${JSON.stringify(fix.wrong)}. Say it exactly their way from now on.`,
  );
}

/** A note when Bob says a name another way than they did. */
export function nameSlipNote(slip: { kind: "again" | "garbled"; said: string; right: string }): Record<string, unknown> {
  if (slip.kind === "again") {
    return systemNote(`You said ${JSON.stringify(slip.said)} again, but they put it right: it is ${JSON.stringify(slip.right)}. Say it exactly their way.`);
  }
  return systemNote(
    `You said ${JSON.stringify(slip.said)}, but what was said is ${JSON.stringify(slip.right)}. If you are not sure you heard a name right, check it casually ("${slip.right}? Love that spot") or refer to it loosely ("that place"), and say it their way.`,
  );
}
