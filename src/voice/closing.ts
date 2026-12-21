import { isClosingLine } from "./natural.js";
import { isNonSpeechTranscript } from "./phone-tree.js";
import { asksIdentity } from "./repeat-guard.js";

// GOODBYE_LOOP_CAP_ENABLED, and ATTITUDE_JOKE_PIVOT_ENABLED with BOB_ATTITUDE_ENABLED (Bob fixes, part 3, bug 2). On
// call 3d9c5c59, with the joke pivot on, Bob finished the goal ("Weekdays 9 to 5 Central works. Thanks so much, have a
// great afternoon!"), never called end_call, and traded "Bye now" / "Same to you" / "Done" with the LQ until 334 s; the
// next test call was refused with CALL_IN_PROGRESS. The pivot's "a joke is never a reason to end the call" read as
// never ending it. After the rollback (call 96bc48c1) Bob hung up after "You too, bye!" as before.
//
// This file decides, from the lines alone, when a call is closing: Bob said bye with the goal done (record_personal_result
// called), or both said bye. From then on the session ends the call itself, whatever the model does: CLOSING_QUIET_MS
// after Bob's last audio has played and they are quiet, at the line past CLOSING_EXCHANGES_MAX goodbye exchanges, or
// CLOSING_BACKSTOP_MS into closing. A goodbye, a joke, or banter never reopens it. A real new question or request may,
// once per call, and a sincere ask of who or what Bob is always does.

/** Quiet, after Bob's last audio has played, that ends a closing call: under the 3 s the brief asks for, with the mark. */
export const CLOSING_QUIET_MS = 2_000;
/** A closing call ends this long after closing began, whatever is said. */
export const CLOSING_BACKSTOP_MS = 15_000;
/** Goodbye exchanges after closing began. The next goodbye from either side, or any further turn of Bob's, ends it. */
export const CLOSING_EXCHANGES_MAX = 2;
/** Both saying bye starts closing only once they have said this many lines: a "Good night!" hello is not the end. */
const MUTUAL_AFTER_LINES = 2;

export type ClosingReason = "mutual_bye" | "goal_done_bye";
/** start: the call is closing now. cap: past the goodbye exchanges, so it ends now. reopen: a real ask opened it again. */
export type ClosingVerdict = "start" | "cap" | "reopen" | null;

/** Words that make a question a new one, not banter: "Wait, what time?", "Before you go, is it this week?". */
const ASK_MARKERS =
  /(?<![\p{L}])(?:wait|hold on|hang on|one more (?:thing|question)|before you go|actually|quick question|real quick)(?![\p{L}])/iu;
/** A request: "Can you have Alex text me?", "Could you tell him...", "Tell him the party moved", "Let her know". */
const REQUEST =
  /(?<![\p{L}])(?:(?:can|could|would|will) you (?:please )?(?:tell|ask|have|let|give|send|pass|text|email|remind|check|make sure|call)|(?:tell|ask|have|remind) (?:him|her|them)|let (?:him|her|them) know)(?![\p{L}])/iu;
/**
 * A sincere ask of who or what Bob is that asksIdentity misses, such as "You're not a real person, are you?" (a review
 * of this branch). Kept here, so the repeat guard's own matcher, which is live with BOB_ATTITUDE_ENABLED, is unchanged.
 */
const IDENTITY_MORE =
  /(?<![\p{L}])(?:you(?:'re|’re| are) not (?:a |an )?(?:real |live |actual )?(?:person|human|robot|bot|ai|machine|computer|recording)|is this (?:a |an )?(?:real |live )?(?:person|human|robot|bot|machine|recording|ai)|am i (?:talking|speaking) (?:to|with) (?:a |an )?(?:real |live )?(?:person|human|robot|bot|machine|computer|ai)|are you (?:even )?real)(?![\p{L}])/iu;
const QUESTION_START =
  /^(?:do|does|did|can|could|would|will|should|is|are|was|were|what|what's|whats|when|when's|where|where's|why|who|who's|how|how's|which)(?![\p{L}'’])/iu;
/** Words too common to tie a question to the goal. */
const COMMON = new Set([
  "the", "and", "for", "from", "with", "about", "that", "this", "what", "when", "where", "which", "there", "them", "they",
  "their", "your", "you're", "have", "find", "need", "needs", "good", "time", "call", "back", "ask", "get", "out", "what's",
  "when's", "just", "some", "will", "would", "could", "should", "does", "into", "over", "then",
]);

function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[’‘]/g, "'");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function contentWords(text: string): string[] {
  return fold(text)
    .split(/[^\p{L}\p{N}']+/u)
    .map((word) => word.replace(/^'+|'+$/g, "").replace(/'s$/, ""))
    .filter((word) => word.length >= 4 && !COMMON.has(word));
}

/** The person Bob calls for, named in the line: "Alex", or "the owner" for a name of more than one word. */
function namesPerson(text: string, name: string): boolean {
  const who = fold(name).trim();
  if (!who) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(who)}(?![\\p{L}\\p{N}])`, "u").test(fold(text));
}

/** A request for the person Bob calls for, by name: "Tell Alex the party moved to Sunday." */
function asksForPerson(text: string, name: string): boolean {
  const who = fold(name).trim();
  if (!who) return false;
  return new RegExp(`(?<![\\p{L}])(?:tell|ask|have|remind|let)\\s+${escapeRegExp(who)}(?![\\p{L}\\p{N}])`, "u").test(fold(text));
}

/** The last sentence of a line: "Okay, I gotta run. Bye!" ends on "Bye!". */
function lastSentence(text: string): string {
  return (
    text
      .trim()
      .split(/(?<=[.!?…])\s+/u)
      .filter((part) => part.trim())
      .at(-1) ?? ""
  );
}

/** They asked who or what Bob is. His answer is the identity rules' own, and it is always given. */
export function asksWhatBobIs(text: string): boolean {
  const line = text.normalize("NFC");
  return asksIdentity(line) || IDENTITY_MORE.test(line);
}

/**
 * A line that says bye: its last sentence is a goodbye and nothing else ("Thanks so much, have a great afternoon!",
 * "Okay, I gotta run. Bye!", "Bye, Dana!"). A farewell word inside an ordinary line ("Friday night", "later this week",
 * "and you?", "Thank you for calling ..., how can I help you?") is not one (a review of this branch).
 */
export function saysBye(text: string, names: readonly string[] = [], vietnamese = false): boolean {
  return isClosingLine(lastSentence(text), names, vietnamese);
}

/**
 * A real new question or request from them, which may open a closing call again: "Wait, one more thing, what's
 * Alex's email?", "Can you tell him to bring the forms?", and always "Are you a bot?", which the identity rules answer.
 * A goodbye, a thank-you, banter ("Done.", "Can you believe this weather?"), and a joke ("How about these nuts?") are
 * not: a question counts only with a word like "wait" or "actually", or when it names the person Bob calls for or
 * something in the goal.
 */
export function realAsk(text: string, context: { principal: string; goal: string | null; names?: readonly string[] }): boolean {
  const line = text.normalize("NFC").trim();
  if (!line || isNonSpeechTranscript(line) || isClosingLine(line, context.names ?? [])) return false;
  if (asksWhatBobIs(line) || REQUEST.test(line) || asksForPerson(line, context.principal)) return true;
  const question = /[?？]/.test(line) || QUESTION_START.test(line.replace(/^(?:so|and|but|oh|okay|ok|um|uh),?\s+/i, ""));
  if (!question) return false;
  if (ASK_MARKERS.test(line) || namesPerson(line, context.principal)) return true;
  const goal = new Set(contentWords(context.goal ?? ""));
  return contentWords(line).some((word) => goal.has(word));
}

/** The note the model gets when the call starts closing. A system item: it asks for nothing, so it adds no wait. */
export function closingNote(): Record<string, unknown> {
  const text =
    "The call is over: the goal is done or you have both said bye. Say nothing more than one short bye if they say one, then call end_call. No joke, no comeback, no new question, and no pivot back to the goal. A joke, a tease, or another goodbye from them does not reopen the call; only a real new question does.";
  return {
    type: "conversation.item.create",
    item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
  };
}

/** One call's closing, judged from Bob's lines, their final lines, and record_personal_result. */
export class ClosingWatch {
  closing = false;
  reason: ClosingReason | null = null;
  /** Their latest final line asked who or what Bob is: his answer is the identity rules' own, and always goes out. */
  answersIdentity = false;
  /** Bob's latest line said bye. */
  private bobBye = false;
  /** Their latest final line said bye, and Bob has not gone on since. */
  private calleeBye = false;
  /** record_personal_result was called. */
  private done = false;
  /** The one reopen for a real ask is used. An ask of who or what Bob is uses none. */
  private reopened = false;
  /** Lines from either side since closing began. */
  private lines = 0;
  /** Their final lines so far. */
  private heard = 0;

  constructor(private readonly context: { principal: string; goal: string | null; names?: readonly string[]; vietnamese?: boolean }) {}

  /** Goodbye exchanges since closing began: a line of theirs and one of Bob's. */
  get exchanges(): number {
    return Math.floor(this.lines / 2);
  }

  /** A line of Bob's, as said. */
  bobLine(text: string): ClosingVerdict {
    this.answersIdentity = false;
    if (this.closing) return this.count();
    if (!saysBye(text, this.context.names ?? [], this.context.vietnamese === true)) {
      // Bob went on with the call: neither side's bye stands.
      this.bobBye = false;
      this.calleeBye = false;
      return null;
    }
    this.bobBye = true;
    if (this.calleeBye && this.heard >= MUTUAL_AFTER_LINES) return this.start("mutual_bye");
    if (this.done) return this.start("goal_done_bye");
    return null;
  }

  /** A final line of theirs. */
  calleeLine(text: string): ClosingVerdict {
    const line = text.trim();
    if (!line || isNonSpeechTranscript(line)) return null;
    this.heard += 1;
    this.answersIdentity = asksWhatBobIs(line);
    if (this.closing) {
      // A sincere ask of who or what Bob is reopens the call every time: the honesty rule answers it.
      if (this.answersIdentity || (!this.reopened && realAsk(line, this.context))) {
        if (!this.answersIdentity) this.reopened = true;
        this.closing = false;
        this.reason = null;
        this.lines = 0;
        this.bobBye = false;
        this.calleeBye = false;
        return "reopen";
      }
      return this.count();
    }
    this.calleeBye = saysBye(line, this.context.names ?? [], this.context.vietnamese === true) && !realAsk(line, this.context);
    if (this.calleeBye && this.bobBye && this.heard >= MUTUAL_AFTER_LINES) return this.start("mutual_bye");
    return null;
  }

  /** record_personal_result was called: Bob's bye, before it or after it, closes the call. */
  goalDone(): ClosingVerdict {
    this.done = true;
    if (!this.closing && this.bobBye) return this.start("goal_done_bye");
    return null;
  }

  /** Bob starts a reply. Past the goodbye exchanges, it is one turn too many, unless it answers who or what he is. */
  bobStarts(): ClosingVerdict {
    return this.closing && !this.answersIdentity && this.lines >= 2 * CLOSING_EXCHANGES_MAX ? "cap" : null;
  }

  /** The owner took the call: what was said before does not close it. */
  reset(): void {
    this.answersIdentity = false;
    this.closing = false;
    this.reason = null;
    this.bobBye = false;
    this.calleeBye = false;
    this.lines = 0;
  }

  private start(reason: ClosingReason): ClosingVerdict {
    this.closing = true;
    this.reason = reason;
    this.lines = 0;
    return "start";
  }

  private count(): ClosingVerdict {
    this.lines += 1;
    return this.lines > 2 * CLOSING_EXCHANGES_MAX ? "cap" : null;
  }
}
