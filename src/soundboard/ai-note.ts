/**
 * Tells xAI that the callee heard a sound effect, so the assistant is not thrown when they react
 * to it. Only a context note: never a response.create. Not sent while a response.cancel is still
 * settling, not before the xAI socket is ready, and dropped once the call is ending.
 */

/** A note that could not go out this soon after its sound started is dropped. */
export const AI_NOTE_MAX_WAIT_MS = 3_000;
/** A response.cancel counts as settling until its response.done, or this long. */
export const CANCEL_SETTLE_MS = 2_000;

export function soundNoteText(label: string): string {
  const name = label.replace(/["\r\n\\]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
  return `[The caller's side heard a sound effect: "${name}". Don't mention it unless they react to it.]`;
}

export function soundNote(label: string): Record<string, unknown> {
  return {
    type: "conversation.item.create",
    item: { type: "message", role: "system", content: [{ type: "input_text", text: soundNoteText(label) }] },
  };
}

export class SoundNotes {
  private pending: { label: string; at: number }[] = [];
  private cancelAt: number | null = null;

  constructor(private readonly now: () => number) {}

  /** A sound started playing on the call. */
  queue(label: string): void {
    this.pending.push({ label, at: this.now() });
    if (this.pending.length > 3) this.pending.shift();
  }

  /** Something the session sent xAI. */
  xaiSent(body: Record<string, unknown>): void {
    if (body.type === "response.cancel") this.cancelAt = this.now();
  }

  /** An event from xAI. A cancelled response ends with response.done. */
  xaiEvent(type: string): void {
    if (type === "response.done") this.cancelAt = null;
  }

  /** The notes to send now. Ending drops them all. */
  take(input: { ending: boolean; ready: boolean }): Record<string, unknown>[] {
    const now = this.now();
    this.pending = input.ending ? [] : this.pending.filter((note) => now - note.at <= AI_NOTE_MAX_WAIT_MS);
    if (this.pending.length === 0 || !input.ready) return [];
    if (this.cancelAt !== null && now - this.cancelAt < CANCEL_SETTLE_MS) return [];
    const notes = this.pending.map((note) => soundNote(note.label));
    this.pending = [];
    return notes;
  }

  hasPending(): boolean {
    return this.pending.length > 0;
  }
}
