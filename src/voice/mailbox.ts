/** voicemail_beep is a machine result that heard the mailbox's beep (machine_end_beep). */
export type MailboxCommand = "voicemail" | "voicemail_beep" | "human" | "hangup";

type Listener = (command: MailboxCommand) => void;

const listeners = new Map<string, Listener>();
const queued = new Map<string, MailboxCommand>();
const heardHuman = new Set<string>();

export function markHumanHeard(callId: string): void {
  heardHuman.add(callId);
}

export function humanWasHeard(callId: string): boolean {
  return heardHuman.has(callId);
}

export function attachMailbox(callId: string, listener: Listener): void {
  listeners.set(callId, listener);
  const waiting = queued.get(callId);
  if (!waiting) return;
  queued.delete(callId);
  listener(waiting);
}

export function forgetMailbox(callId: string): void {
  listeners.delete(callId);
  queued.delete(callId);
  heardHuman.delete(callId);
}

export function signalMailbox(callId: string, command: MailboxCommand): void {
  const listener = listeners.get(callId);
  if (listener) {
    listener(command);
    return;
  }
  queued.set(callId, command);
}

export function resetMailboxes(): void {
  listeners.clear();
  queued.clear();
  heardHuman.clear();
}
