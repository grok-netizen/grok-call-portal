import {
  asksForAMoment,
  isExplicitHoldLine,
  isOneWayAnnouncement,
  isQueueRecordingLine,
  isTransferRecording,
  normalizePhoneTreeLine,
} from "./phone-tree.js";

// BOB_CALL_FIXES_ENABLED, fix 3 (call 0099d255): a phone_tree call reached a recorded message and Bob sat silent ~10
// minutes (593 s) until the owner hung up by hand. Before a person is reached a phone tree's turns are manual, so Bob speaks only
// for a menu, a person, or a voicemail; a one-way recording that opens "Thank you for calling ..." reads as a hold; and
// a voicemail-like greeting waits for a beep with no time limit. Nothing ever ended such a call before its cap.
//
// This watch judges whether such a line is plainly dead. The session tells it about the far end's lines, about Bob's
// own keys and answers, and when hold music starts, and asks it once a second, with when the line last had sound on it
// (a voice, music, or ringing, however soft). It never asks xAI for anything. Its clock measures progress: a menu that
// asks for a choice, or Bob answering one. Once the line says to wait, or plays hold music, the call is on a hold, and
// only a long silence there is dead: promos, queue messages, and music never are.
//
// Call b3d73233: the watch ended when the call went live, and the call had gone live on a recording, so nothing ended
// six minutes of silence. It now goes on while the call is live until the far end has heard Bob (`unanswered`): then
// the call is dead once no one on the line has said anything more for DEAD_RECORDING_NO_PROMPT_MS, whatever noise the
// line carries, which leaves the live call's own silence check, sooner, its turn first. It is dead too when the far
// end has only repeated itself for that long. The hold that led to the person is over when the call goes live; a hold
// the person then asks for counts for as long as the live call itself keeps it; and a call that held before the person
// holds again when it leaves them.
//
// Back from a hold, on a call Bob has already spoken on, nothing makes him speak first: he answers whoever has the call
// when they stop. So there only silence is dead (`resumed`): 45 s with no words of theirs and no voice, and Bob not
// heard since. Someone who talks that long before he gets a word in is no recording, however alike two of her lines are.
//
// A call that does not go live on a recording hears the rest of it a stretch at a time, each in a transcript of its
// own. Once a line's speaker is the one calling, the session tells the watch so for the lines that follow: the
// recording's offer to transfer holds nothing in any of them, and unbroken sound that was taken for hold music before
// its words came in was the recording itself.
//
// Call 1d88e528: one court greeting arrived as eight transcripts of the same utterance still playing, each the words
// of the one before and then more, from "Thank you for calling ..." through "For civil suit". The line was still loud.
// sameRecording shares word sets, so a longer copy of the same opening scores as the recording played again, and
// repeats() is any such pair in the buffer. A one-way greeting does not start the clock over, so at 45 s the call hung
// up (recording_repeats) while new words were still arriving. PHONE_TREE_PREFIX_GROWTH_ENABLED: a later line whose
// words begin with an earlier line's, and then go on, is that utterance still playing, not a second play. The watch
// keeps it as the one line, and such a pair is not a repeat. The same words again, or the same words with one of them
// heard differently, still are. The greeting is still not a hold, and 10 s of quiet after it still ends the call.

/** Without progress for this long, with a recording repeating or nothing on the line at all, the line is dead. */
export const DEAD_RECORDING_NO_PROMPT_MS = 45_000;
/** A recording that spoke, and then this long with no sound on the line, is dead. */
export const DEAD_RECORDING_QUIET_MS = 10_000;
/** On a hold, only this long with nothing at all on the line, no sound and no words, is dead. */
export const DEAD_HOLD_QUIET_MS = 300_000;
/** How often the session asks the watch. */
export const DEAD_RECORDING_CHECK_MS = 1_000;
/**
 * Sound this loud (RMS of the 8 kHz line) is something on it: soft hold music too, which is quieter than the 450 the
 * call counts as a voice. A quiet line's hiss is well under it.
 */
export const LINE_SOUND_RMS = 150;
/** Lines kept to tell a recording playing again. */
const LINES_KEPT = 20;

export type DeadRecordingReason = "recording_then_quiet" | "recording_repeats" | "dead_air" | "quiet_on_hold" | "unanswered" | "recording_over";

/**
 * Where a far-end line is heard, for what an offer to transfer in it means: on the phone tree before a person, on a
 * live call, or while a caller's recording plays (a line before it said its speaker is the one calling).
 */
export type LineHeard = "tree" | "live" | "recording";

export interface DeadRecordingVerdict {
  reason: DeadRecordingReason;
  /** Since the last progress, or since the watch began. */
  sincePromptMs: number;
  /** Since the line last had sound or words on it. */
  quietMs: number;
  /** The recording's lines since the last progress. */
  lines: number;
  /** The latest of them, as heard. */
  line: string | null;
}

/** Words that say to wait on the line, beyond the phone tree's own hold, queue, transfer, and "one moment" wording. */
const WAIT_WORDS = /\b(?:hold(?:ing)?|transferr?(?:ing|ed)|connect(?:ing|ed) you|one moment|one sec(?:ond)?|just a (?:moment|minute|second)|hang on|bear with)\b/;
/**
 * An offer to transfer, as a recording makes it: "I can transfer you a live agent", "we could also transfer your call",
 * "I'd be happy to transfer you", or the rest of one whose first words were in the transcript before ("transfer you a
 * live agent or you can ..."). A transfer being made is not one: "Let me transfer you", "I'll transfer you now".
 */
const RECORDED_OFFER = /(?:^|\b(?:can|could|may|(?:happy|glad|able|love|like) to) (?:also )?)transfer (?:you|your call)\b/g;
/**
 * An offer to transfer, as anyone words it: "I can transfer you", "Can I transfer you?", "Would you like me to transfer
 * you?", or one a sentence starts in the middle of.
 */
const TRANSFER_OFFERED =
  /(?:^|\b(?:(?:i|we) (?:can|could|may) (?:also )?|(?:can|could|may|shall|should) (?:i|we) |(?:like|want) (?:me|us) to ))transfer (?:you|your call)\b/;
/** The sentence leaves it to the caller: a question, "if you'd like", "or take a message". Not "I'll see if I can". */
const LEFT_TO_THE_CALLER = /\?$|\bif (?:you|that|needed|necessary)\b|\bor\b|\bwould you like\b|\bdo you want\b/;

/** `line` without the offers to transfer that wait for the caller's answer. One that is simply made stays. */
function withoutOpenOffers(line: string): string {
  return line
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => (LEFT_TO_THE_CALLER.test(sentence) ? sentence.replace(TRANSFER_OFFERED, " ") : sentence))
    .join(" ");
}

/**
 * The line says to wait: hold, queue, transfer, or "one moment" words ("Please hold", "Your call is being transferred",
 * "Doctor Smith's office, can you hold please?", "Okay, I can transfer you to the front desk."). The call is on a hold
 * from then on.
 *
 * Call b3d73233: a one-way announcement's offer to transfer ("Hi, this is Mike calling from ... If you have any
 * questions, I can transfer you a live agent or you can call us back at ...") holds nothing. A recording that does not
 * listen is transferring no one, and read as a hold it kept a silent line up for minutes. That goes for the transcript
 * that is itself the announcement, and, `heard` "recording", for every line while a caller's recording plays: the
 * offer comes a stretch later than the words that say whose recording it is. Hold wording with it still holds
 * ("... Please hold for the next available agent."). Anyone else's "I can transfer you" holds, as before: it is often
 * followed by the transfer itself, with no other word.
 *
 * `heard` "live": on a live call, an offer that waits for the caller's answer holds nothing either ("I can transfer
 * you if you'd like.", "Would you like me to transfer you?"). Bob owes the answer, and the line is not on a hold until
 * he gives it. An offer simply made ("Okay, I can transfer you to the front desk.") still holds.
 */
export function waitsOnTheLine(text: string, heard: LineHeard = "tree"): boolean {
  let said = normalizePhoneTreeLine(text);
  // A recording's offer, however it words it, an offer that asks included ("Would you like me to transfer you?").
  if (heard === "recording" || isOneWayAnnouncement(text)) said = withoutOpenOffers(said).replace(RECORDED_OFFER, " ");
  if (heard === "live") said = withoutOpenOffers(said);
  return isExplicitHoldLine(said) || isQueueRecordingLine(said) || isTransferRecording(said) || asksForAMoment(said) || WAIT_WORDS.test(said);
}

function words(text: string): string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .split(/[^\p{L}\p{N}']+/u)
    .map((word) => word.replace(/^'+|'+$/g, ""))
    .filter(Boolean);
}

/**
 * The same recording, heard twice: the same words, or, for a line of four words or more, nearly all of them shared, as
 * the transcriber may hear a word differently each time ("closed" or "now closed").
 */
export function sameRecording(a: string, b: string): boolean {
  const first = words(a);
  const second = words(b);
  if (first.length === 0 || second.length === 0) return false;
  if (first.join(" ") === second.join(" ")) return true;
  if (Math.min(first.length, second.length) < 4) return false;
  const one = new Set(first);
  const two = new Set(second);
  const shared = [...one].filter((word) => two.has(word)).length;
  return shared / new Set([...one, ...two]).size >= 0.8;
}

/**
 * One utterance still being transcribed, not a second play: `later` is `earlier`'s words, in order, and then more.
 * A finished line heard again is the same length, or differs in the words themselves ("closed" or "now closed").
 */
export function isPrefixGrowth(earlier: string, later: string): boolean {
  const first = words(earlier);
  const second = words(later);
  if (first.length === 0 || second.length <= first.length) return false;
  return first.every((word, index) => second[index] === word);
}

/** What the transcript says when the call hangs up on a dead recording. */
export function deadRecordingLine(reason: DeadRecordingReason): string {
  switch (reason) {
    case "recording_then_quiet":
      return "Hung up: the recording ended and the line stayed quiet for 10 s, with no menu, hold, or person.";
    case "recording_repeats":
      return "Hung up: the recording kept repeating for 45 s, with no menu answered, hold, or person.";
    case "dead_air":
      return "Hung up: nothing on the line for 45 s, no recording, menu, hold, or person.";
    case "quiet_on_hold":
      return "Hung up: on hold with nothing on the line for 5 minutes.";
    case "unanswered":
      return "Hung up: the call went live, and for 45 s the assistant said nothing and no one on the line said anything more.";
    case "recording_over":
      return "Hung up: a recorded announcement played, and for 45 s after it no one on the line said anything more.";
  }
}

export class DeadRecordingWatch {
  private promptAt: number;
  private lines: { text: string; at: number }[] = [];
  /** The menu the clock last started over on, until Bob answers it: the same menu again, unanswered, is a loop. */
  private lastMenu: string | null = null;
  /** The line said to wait, or played hold music: only a long silence is dead now. It stays while no person has the call. */
  private holding = false;
  /** That hold is from sound alone: unbroken sound taken for hold music, with no word that said to wait. */
  private soundHold = false;
  /** The call held before it went live. Off the live call again, it holds again. */
  private heldBefore = false;
  /** Back from a hold: when the far end was last talking, by more than a finished line of theirs (voice). */
  private voiceAt = -Infinity;
  /**
   * PHONE_TREE_PREFIX_GROWTH_ENABLED (call 1d88e528). A later line that continues an earlier one is that utterance
   * still playing. Missing keeps a longer copy of the same words as the recording played again.
   */
  private readonly prefixGrowth: boolean;

  /** `now` starts the clock: the phone tree has just begun, with nothing heard yet. */
  constructor(now: number, options?: { prefixGrowth?: boolean }) {
    this.promptAt = now;
    this.prefixGrowth = options?.prefixGrowth === true;
  }

  /** A far-end line that asks for a choice. Progress, unless it is the same menu again with no answer since. */
  menu(text: string, now: number): void {
    if (this.lastMenu != null && sameRecording(this.lastMenu, text)) {
      this.line(text, now);
      return;
    }
    this.lastMenu = text;
    this.restart(now);
  }

  /** Bob pressed keys or answered a menu: progress. */
  acted(now: number): void {
    this.lastMenu = null;
    this.restart(now);
  }

  /** The line said to wait, or, `sound`, plays what is taken for hold music: a hold from now on. */
  hold(now: number, sound = false): void {
    this.soundHold = sound && (this.soundHold || !this.holding);
    this.holding = true;
    this.restart(now);
  }

  /**
   * The line's words say a caller's recording is playing. Unbroken sound before them was that recording, not hold
   * music: a hold that sound alone made is over. One the line asked for in words stays.
   */
  recording(): void {
    if (!this.soundHold) return;
    this.soundHold = false;
    this.holding = false;
  }

  /**
   * A far-end line with nothing to act on in it: a recording speaking, a promo, or a menu nobody answered, again.
   * With prefix growth, a line that only continues the latest one replaces it: one utterance, still playing.
   */
  line(text: string, now: number): void {
    const last = this.lines.at(-1);
    if (this.prefixGrowth && last && isPrefixGrowth(last.text, text)) {
      last.text = text;
      last.at = now;
      return;
    }
    this.lines = [...this.lines, { text, at: now }].slice(-LINES_KEPT);
  }

  /**
   * Back from a hold, the far end is talking now: words of a turn still coming in, or a voice xAI hears. No line of
   * theirs yet, and not the line's sound, which noise makes too.
   */
  voice(now: number): void {
    this.voiceAt = now;
  }

  /** Nothing to judge now (a person, the owner, or a voicemail has the call): the clock starts over. A hold stays a hold. */
  rest(now: number): void {
    this.restart(now);
  }

  /** The call went live: the hold that led to whoever answered is over, and the clock starts over. */
  live(now: number): void {
    this.heldBefore ||= this.holding;
    this.holding = false;
    this.soundHold = false;
    this.restart(now);
  }

  /**
   * The call left the live call it was on, for a hold or back to the menu: the clock starts over, and what was said on
   * the live call is no recording's. A call that held before the person holds again, as it would have all along.
   */
  offLive(now: number): void {
    if (this.heldBefore) this.holding = true;
    this.restart(now);
  }

  /**
   * Null while the line may still lead somewhere. `lastSoundAt` is when the line last had sound on it, or null.
   * `unanswered`: the call is live and the far end has not heard Bob yet. Then only their words count, not the line's
   * sound: with none for DEAD_RECORDING_NO_PROMPT_MS since the call went live, or since their last line, it is dead;
   * and so is a far end that has said the same thing twice in that long, with Bob never heard. `repHold`: the person
   * asked Bob to hold and the live call is waiting for them, so, as on any hold, only a long silence is dead.
   * `resumed`: that live call is one back from a hold. Their voice counts as their words do (voice), and saying the
   * same thing twice is no sign of a recording: a person who is not interrupted does.
   */
  verdict(now: number, lastSoundAt: number | null, unanswered = false, repHold = false, resumed = false): DeadRecordingVerdict | null {
    const last = this.lines.at(-1) ?? null;
    const heardAt = Math.max(this.promptAt, last?.at ?? -Infinity, lastSoundAt ?? -Infinity);
    const quietMs = now - heardAt;
    const sincePromptMs = now - this.promptAt;
    const found = (reason: DeadRecordingReason): DeadRecordingVerdict => ({
      reason,
      sincePromptMs,
      quietMs,
      lines: this.lines.length,
      line: last?.text ?? null,
    });
    if (this.holding || (unanswered && repHold)) return quietMs >= DEAD_HOLD_QUIET_MS ? found("quiet_on_hold") : null;
    if (unanswered) {
      const saidAt = Math.max(this.promptAt, last?.at ?? -Infinity, resumed ? this.voiceAt : -Infinity);
      if (now - saidAt >= DEAD_RECORDING_NO_PROMPT_MS) return found("unanswered");
      return !resumed && last && sincePromptMs >= DEAD_RECORDING_NO_PROMPT_MS && this.repeats() ? found("recording_repeats") : null;
    }
    if (last && quietMs >= DEAD_RECORDING_QUIET_MS) return found("recording_then_quiet");
    if (!last && quietMs >= DEAD_RECORDING_NO_PROMPT_MS) return found("dead_air");
    if (last && sincePromptMs >= DEAD_RECORDING_NO_PROMPT_MS && this.repeats()) return found("recording_repeats");
    return null;
  }

  private restart(now: number): void {
    this.promptAt = now;
    this.lines = [];
  }

  /** A line of the recording's was heard again since the last progress. A later continuation of an earlier line is not. */
  private repeats(): boolean {
    return this.lines.some((line, index) =>
      this.lines.slice(index + 1).some((later) => this.countsAsRepeat(line.text, later.text)),
    );
  }

  /** The same recording, heard again. Prefix growth is one utterance still playing, and only when that switch is on. */
  private countsAsRepeat(earlier: string, later: string): boolean {
    if (this.prefixGrowth && isPrefixGrowth(earlier, later)) return false;
    return sameRecording(earlier, later);
  }
}
