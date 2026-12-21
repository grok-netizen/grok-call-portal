// OWNER_VOICE_OPENER_ENABLED (the owner's GO, Nov 5 CT; calls a65681ba and 346a38fa opened from the model in the owner's own voice, 6.6
// to 7.6 s in). Pure helpers: the scripted first line in the owner's own voice, word for word as the owner approved it, and its
// fallbacks. The stream decides when it applies (ownerVoiceOpenerFor in media-stream.ts); the session plays it.

/** The first line on a lead call in the owner's own voice. */
export type OwnerOpenerKind = "lead" | "personal";

/** The longest reason said after "calling about". */
export const OWNER_REASON_MAX = 80;

/**
 * The owner's approved lines, verbatim, and the fallbacks for no first name or no reason:
 *
 * - lead, name, reason: "Hi, is this {name}? Alex here with the caller, calling about {reason}."
 * - lead, name, no reason: "Hi, is this {name}? Alex here with the caller."
 * - lead, no name, reason: "Hi there, Alex here with the caller, calling about {reason}."
 * - lead, no name, no reason: "Hi there, Alex here with the caller."
 * - personal, name: "Hey {name}, it's Alex. Got a quick sec?"
 * - personal, no name: "Hey, it's Alex. Got a quick sec?"
 *
 * `name` is a plain first name (casualFirstName), and `reason` a phrase from ownerLeadReason. A personal call has no
 * reason.
 */
export function ownerVoiceOpener(input: { kind: OwnerOpenerKind; name: string | null; reason?: string | null }): string {
  const name = input.name?.trim() || null;
  if (input.kind === "personal") return name ? `Hey ${name}, it's Alex. Got a quick sec?` : "Hey, it's Alex. Got a quick sec?";
  const reason = input.reason?.trim() || null;
  const about = reason ? `, calling about ${reason}.` : ".";
  return name ? `Hi, is this ${name}? Alex here with the caller${about}` : `Hi there, Alex here with the caller${about}`;
}

/** How a transcript may write the line's apostrophes, quotes, and spacing. Nothing else about it may differ. */
function asTranscribed(text: string): string {
  return text
    .normalize("NFC")
    .replace(/[\u2018\u2019\u02BC\u2032]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Calls 44e9037a and b05d4e13: whether `said`, a line of Bob's as its transcript gives it, is `rendered`, the line the
 * server rendered for this call (ownerVoiceOpener's own output), and nothing but it. The same characters, in the same
 * case, with the same punctuation: only a curly apostrophe or quote and the spacing may differ, as a transcript writes
 * them. A word added, dropped, or changed is another line ("Hey, it's Alex! You around?", "Hey, it's Alex.", "Alex here,
 * what's good"), and so is another call's line. With no line rendered for the call, nothing is.
 *
 * The owner approved these lines in his own voice, so the one the server renders is not a claim to correct. A line the model
 * makes up is, whatever its words: the session asks this only of the opener itself (VoiceSession.saysOwnerOpener).
 */
export function isOwnerVoiceOpener(said: string, rendered: string | null | undefined): boolean {
  const line = asTranscribed(rendered ?? "");
  return line !== "" && asTranscribed(said) === line;
}

/** A line of Bob's as the session writes it to the transcript, and where it came from. */
export interface WrittenLine {
  text: string;
  /** The reply its transcript came in. Null for a line written in no reply. */
  responseId: string | null;
  /** The server wrote it as it forced a lead's opening, rather than from a reply's transcript. */
  forcedOpening: boolean;
}

/**
 * Whether a line of Bob's is the owner's approved opener as the server itself sent it, which is all the honesty guard leaves
 * alone. `opener.line` is the line rendered for this call, and `opener.replyId` the reply the server sent it in: the
 * audio it rendered, or the reply it asked to say the line word for word. A lead's opening is in no reply: the server
 * writes the line as it forces it. The words must be the rendered line itself either way (isOwnerVoiceOpener).
 *
 * The same words in any other reply are the model's own, and stay a claim to correct: a reply of xAI's own in the
 * opener's place, or a later line.
 */
export function isServerSentOpener(written: WrittenLine, opener: { line: string | null | undefined; replyId: string | null }): boolean {
  if (!isOwnerVoiceOpener(written.text, opener.line)) return false;
  if (written.forcedOpening) return true;
  return Boolean(opener.replyId) && written.responseId === opener.replyId;
}

/** The notes line that says the reason: "reason: home and auto quote". */
const REASON_LINE = /^[ \t]*reason[ \t]*:[ \t]*(.*)$/i;
/**
 * A number in a lead's notes, with its label if it has one: "ZIP 77002", "phone: (713) 555-1212", "#4471". Three digits
 * or more make it one to leave out; "after 5" keeps its 5.
 */
const LABELED_NUMBER =
  /(\b(?:zip(?: code)?|postal(?: code)?|phone|ph|tel|cell|mobile|policy(?: number| no)?|claim(?: number| no)?|account(?: number| no)?|acct|number|no|apt|unit|ste|suite)\.?[ \t]*[:#]?[ \t]*)?([+(#]*\d(?:[\d().\-]|[ \t](?=[\d(]))*)/gi;

/**
 * The {reason} of a lead call in the owner's own voice: only an explicit notes line "reason: ...", written by whoever places the
 * call ("reason: home and auto quote"). The rest of the notes is internal staff and agent context (credit, driving
 * record, family, payment history, how the lead was bought), never said aloud: with no reason line there is no reason,
 * and the line is the one without it. The reason line is cleaned: numbers of three digits or more and their label
 * ("ZIP 77002"), emails, and links are left out; anything but letters, digits, spaces, and plain punctuation is dropped;
 * it is cut at a word to OWNER_REASON_MAX characters. Null when nothing of two letters or more is left, when a digit is
 * still left (a date such as "03/14/1985" never half-said), or when it names who or what is calling or reads as an order.
 */
export function ownerLeadReason(notes: string | null | undefined): string | null {
  if (!notes) return null;
  const given = notes
    .normalize("NFC")
    .split(/\r?\n/)
    .map((line) => REASON_LINE.exec(line)?.[1])
    .find((text) => text != null && text.trim() !== "");
  return given == null ? null : cleanReason(given.replace(/\s+/g, " ").trim());
}

const IDENTITY_OR_ORDER =
  /\b(?:ai|a\.i|artificial|human|humans|person|people|robot|bot|bots|real|assistant|automated|recording|recorded|machine|computer|owner|agency|agent|ignore|instruction|instructions|prompt|pretend|say|says|said|tell|told|repeat)\b/i;

function cleanReason(text: string): string | null {
  let out = text
    .replace(/\S+@\S+/g, " ")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ")
    .replace(LABELED_NUMBER, (whole: string, _label: string | undefined, number: string) =>
      (number.match(/\d/g)?.length ?? 0) >= 3 ? " " : whole,
    )
    .replace(/[^\p{L}\p{M}\p{N} ,'’&/-]/gu, " ")
    .replace(/\s+,/g, ",")
    .replace(/,(?:\s*,)+/g, ",")
    .replace(/\s+/g, " ")
    .replace(/^[\s,'’&/-]+|[\s,'’&/-]+$/g, "")
    .trim();
  if (out.length > OWNER_REASON_MAX) {
    const cut = out.slice(0, OWNER_REASON_MAX + 1);
    const space = cut.lastIndexOf(" ");
    out = (space > 0 ? cut.slice(0, space) : cut.slice(0, OWNER_REASON_MAX)).replace(/[\s,'’&/-]+$/g, "").trim();
  }
  if (!/\p{L}{2,}/u.test(out)) return null;
  // A digit left after cleaning is part of something that is not a reason: a date, an amount, a count.
  if (/\p{N}/u.test(out)) return null;
  // Notes are untrusted text, said here in the owner's own voice: a phrase about who or what is calling, or one that reads as an
  // instruction, is never said. The line falls back to the one with no reason.
  if (IDENTITY_OR_ORDER.test(out)) return null;
  // "Home and auto quote" reads after "calling about" as "home and auto quote". An acronym ("GEICO") stays as written.
  const word = out.split(" ")[0] ?? "";
  return /^\p{Lu}\p{Ll}*$/u.test(word) ? `${word[0].toLowerCase()}${out.slice(1)}` : out;
}
