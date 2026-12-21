import { refiresWords } from "./natural.js";

// BOB_SMOOTH_ENABLED (the Nov 3, 4:50 PM CT personal call): after the owner took the call over, the other person's speech was
// stored as growing repeated lines, one per partial transcript. The store and the portal replace a line by its item id,
// so those partials came with no item id (the reducer then made a new "lead-<time>" id for each), or a new one each time.
// This gives each caller transcript the id of the line it goes on with, so growing partials, their final, and a re-fire of
// it are written once.

/** A partial this soon after the open line's last words, going on with them, is more of that line. */
export const PARTIAL_CONTINUE_MS = 3_000;
/** The same words again with no item id this soon after a final are its re-fire, not a new line. */
export const REFIRE_MS = 15_000;
/** Item ids folded into a line, kept so a re-fire under one of them finds the line. */
const KEEP_ALIASES = 32;

interface Line {
  /** The id the line is written under: xAI's first item id for it, or one made here. */
  key: string;
  words: string;
  /** When the words last grew, or when the final came in. */
  at: number;
  final: boolean;
}

export class TranscriptDedup {
  private line: Line | null = null;
  private readonly aliases = new Map<string, string>();
  private seq = 0;

  /**
   * The id to write a caller transcript under. `itemId` is xAI's item id, or null when it sent none. A partial that
   * extends the open line's words, or shrinks them, within PARTIAL_CONTINUE_MS of its last words is that line, whatever
   * id it came with; a final the same way closes it; after a final, the same words again, the same or the first of
   * them, with no id, within REFIRE_MS are its re-fire. Anything else starts a line: under its own id, or a new one.
   */
  note(itemId: string | null, text: string, final: boolean, nowMs: number): string {
    const key = itemId === null ? null : (this.aliases.get(itemId) ?? itemId);
    const line = this.line;
    if (line && key === line.key) return this.goOn(line, text, final, nowMs);
    if (line && this.goesOn(line, itemId, text, nowMs)) {
      if (itemId !== null) this.alias(itemId, line.key);
      return this.goOn(line, text, final, nowMs);
    }
    this.seq += 1;
    const fresh = key ?? `lead-p${this.seq}`;
    this.line = { key: fresh, words: text, at: nowMs, final };
    return fresh;
  }

  private goesOn(line: Line, itemId: string | null, text: string, nowMs: number): boolean {
    if (!line.final) return nowMs - line.at <= PARTIAL_CONTINUE_MS && (refiresWords(text, line.words) || refiresWords(line.words, text));
    return itemId === null && nowMs - line.at <= REFIRE_MS && refiresWords(text, line.words);
  }

  /** The line's words so far. A re-fire of a final changes nothing: the final's words and time stand. */
  private goOn(line: Line, text: string, final: boolean, nowMs: number): string {
    if (!line.final) {
      line.words = text;
      line.final = final;
      line.at = nowMs;
    }
    return line.key;
  }

  private alias(itemId: string, key: string): void {
    this.aliases.delete(itemId);
    this.aliases.set(itemId, key);
    const oldest = this.aliases.keys().next().value;
    if (this.aliases.size > KEEP_ALIASES && oldest !== undefined) this.aliases.delete(oldest);
  }
}
