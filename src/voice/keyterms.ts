import { namesIn } from "./names.js";

// VOICE_KEYTERMS_ENABLED (follow-up 9b). xAI's transcriber takes key terms: words and names to listen for, sent in the
// session config (audio.input.transcription.keyterms). Today a lead call sends the static list in config/agent.json
// ("Owner", "the caller", "Houston", ...), a personal call only whom it calls for and whom it calls, and a
// client-service call the agency and the insureds. On call 1f824222 Jordan said "Sam and E's" and it came through as
// "M and E's". On, every live call sends the static list, then whom it calls, whom it calls for, its own per-call terms,
// and the names of people and places in its goal and its notes: each once, trimmed, at most KEYTERM_MAX_CHARS long, at
// most KEYTERMS_MAX in all, and never a phone number, an email, a web address, or a policy number.

/** At most this many key terms in a session: the cap the agent config's own schema holds them to. */
export const KEYTERMS_MAX = 100;
/** A key term at most this long, as the agent config's schema holds them. */
export const KEYTERM_MAX_CHARS = 50;

/** One key term, tidied, or null when it is not one: too short or long, or with a digit, an email, or a web address. */
export function safeKeyterm(term: string | null | undefined): string | null {
  const tidy = (term ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s"'“”‘’(\[,.;:-]+|[\s"“”‘’)\],.;:-]+$/gu, "")
    .trim();
  if (tidy.length < 2 || tidy.length > KEYTERM_MAX_CHARS) return null;
  // A digit anywhere keeps out phone, policy, account, and claim numbers; an @ or a web address keeps out emails and links.
  if (/\p{N}/u.test(tidy) || /@/.test(tidy) || /https?:|www\.|\.(?:com|net|org|io)\b/i.test(tidy)) return null;
  if (!/\p{L}{2,}/u.test(tidy)) return null;
  return tidy;
}

/**
 * A name for key terms: the whole of it, then, when it joins names with "and" and each is a name of its own, each part
 * ("Tam and Phi": "Tam", "Phi"). "Sam and E's" is one place: "E's" is no name alone, so it is kept whole only.
 */
function withParts(name: string): string[] {
  const parts = name.split(/\s+(?:and|&)\s+/u);
  if (parts.length < 2 || parts.some((part) => part.replace(/[^\p{L}]/gu, "").length < 3)) return [name];
  return [name, ...parts];
}

export interface CallTerms {
  /** The static list, from config/agent.json. */
  base: readonly string[];
  /** Whom the call is to. */
  callee?: string | null;
  /** Whom it calls for. */
  caller?: string | null;
  /** The call's own terms today, such as a client-service call's insureds. */
  extra?: readonly string[];
  goal?: string | null;
  notes?: string | null;
}

/** VOICE_KEYTERMS_ENABLED: the call's key terms, in order: the static list, then the call's own names. */
export function callKeyterms(input: CallTerms): string[] {
  const candidates = [
    ...input.base,
    input.callee,
    input.caller,
    ...(input.extra ?? []),
    ...namesIn(input.goal ?? "").flatMap(withParts),
    ...namesIn(input.notes ?? "").flatMap(withParts),
  ];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const term = safeKeyterm(candidate);
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(term);
    if (out.length === KEYTERMS_MAX) break;
  }
  return out;
}
