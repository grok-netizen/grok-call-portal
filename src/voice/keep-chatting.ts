import { isBackchannel, isBareThanks, isClosingLine } from "./natural.js";

// BOB_HUMAN_ENABLED, follow-ups 8a and 8b (call 1f824222: Jordan, person mode, all flags on, 99 s). The goal said "keep
// talking, let her talk as long as she wants". Bob asked "anything else on your mind" once, took her "Okay" for a close,
// said "Enjoy dinner tonight", and hung up himself after about 60 s (hangupReason assistant). When she started talking
// again ("Oh my god..."), he said bye again over her.
//
// When the goal or the notes ask Bob to keep the conversation going, his end_call is turned down until one of these:
// they clearly say they need to go, or two of their turns in a row are low-energy ("Okay", "Yeah", "Mm") and any time
// the goal asks for has passed. It is never let through while they are mid-sentence or right after a new exclamation.
// Turned down, Bob is asked for one open, specific follow-up about something they said. A time limit's wrap-up ends
// the call as it always has.

export interface KeepChatting {
  /** The least time the goal asks for, in ms, or 0 when it names none. */
  minMs: number;
}

const KEEP_GOING =
  /\b(?:keep (?:talking|chatting|the (?:conversation|chat|call) going|(?:her|him|them) (?:talking|on the (?:line|phone))|it going)|let (?:her|him|them) talk|as long as (?:she|he|they) (?:wants?|likes?|needs?)|(?:no|don'?t) rush|don'?t (?:hang up|end the call|cut (?:her|him|them) off|rush (?:her|him|them|off))|chat (?:for )?(?:a while|a bit|as long as)|stay on the (?:line|phone) (?:with (?:her|him|them) )?(?:as long|for a while))\b/i;

const COUNT: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fifteen: 15, twenty: 20,
  thirty: 30, "a couple of": 2, "a couple": 2, "a few": 3,
};

const AT_LEAST = /\b(?:at least|for (?:at least |a good |about )?|a good|no less than)\s*(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|a couple(?: of)?|a few)\s*(minutes?|mins?|hours?)\b/i;

/** The goal or the notes ask Bob to keep the conversation going, and for how long at least. Null when they do not. */
export function keepChattingGoal(goal: string | null | undefined, notes?: string | null): KeepChatting | null {
  const text = `${goal ?? ""}\n${notes ?? ""}`;
  const keep = KEEP_GOING.test(text);
  const least = text.match(AT_LEAST);
  if (!keep && !least) return null;
  if (!least) return { minMs: 0 };
  const amount = /^\d+$/.test(least[1]) ? Number(least[1]) : (COUNT[least[1].toLowerCase()] ?? 0);
  const unit = /^h/i.test(least[2]) ? 3_600_000 : 60_000;
  return { minMs: Math.min(amount * unit, 2 * 3_600_000) };
}

/** A low-energy turn: "Okay", "Yeah", "Mm", "Mhm", "Sure", "Cool", a thank-you, a laugh. Not a cue to close. */
export function lowEnergy(text: string): boolean {
  const line = text.trim();
  if (!line) return false;
  return isBackchannel(line) || isBareThanks(line) || /^(?:ha(?:ha)+|hah|lol|hm+|mhm+|mm+|uh[- ]huh)[.!]*$/i.test(line);
}

/** They clearly say they need to go. */
export function needsToGo(text: string): boolean {
  const line = text.normalize("NFC").replace(/[’‘]/g, "'");
  if (isClosingLine(line)) return true;
  return /\b(?:(?:i|we)(?:'ve| have)? (?:gotta|got to|have to|need to|should|must|better) (?:go|run|get going|hop off|head out|jump off|get off|get back)|i'?ll let you go|let you go|talk (?:to you )?(?:later|soon|tomorrow)|catch you later|call you back|(?:gotta|got to|have to|need to) go|(?:dinner|food)(?:'s| is) ready|i'?m (?:heading|going) (?:out|to bed|to sleep)|can'?t talk (?:right )?now|that'?s all for now|good ?night|bye(?:-bye)?|goodbye|see (?:you|ya))\b/i.test(
    line,
  );
}

/** A new exclamation: "Oh my god", "No way!", "Guess what". Right after one, the call is not closing. */
export function exclaims(text: string): boolean {
  const line = text.trim();
  if (!line || lowEnergy(line)) return false;
  return (
    /\b(?:oh my (?:god|gosh)|omg|oh wow|wow|no way|whoa|guess what|you won'?t believe|holy|seriously|oh no|oh man|wait till|wait until)\b/i.test(line) ||
    /!/.test(line)
  );
}

export type CloseReason = "talking" | "unfinished" | "time_limit" | "needs_to_go" | "low_energy" | "exclaimed" | "minimum" | "keep_chatting";

export interface CloseVerdict {
  close: boolean;
  reason: CloseReason;
  /** Their low-energy turns in a row. */
  lows: number;
}

/** How the conversation is going, from their final turns, for a call whose goal asks Bob to keep it going. */
export class ChatPace {
  private lows = 0;
  private gone = false;
  private exclaimed = false;
  private said: string | null = null;

  /** One of their final turns. */
  hear(text: string): void {
    const line = text.replace(/\s+/g, " ").trim();
    if (!line) return;
    const low = lowEnergy(line);
    // "I gotta go" then "Okay" is still going. Anything new after it is not.
    this.gone = needsToGo(line) || (this.gone && low);
    this.exclaimed = !this.gone && exclaims(line);
    this.lows = low ? this.lows + 1 : 0;
    if (!low && !this.gone) this.said = line;
  }

  /** The latest thing they said that was more than "Okay": what a follow-up can be about. */
  lastSaid(): string | null {
    return this.said;
  }

  verdict(input: { elapsedMs: number; minMs: number; talking: boolean; unfinished: boolean; timeLimit: boolean }): CloseVerdict {
    const lows = this.lows;
    if (input.talking) return { close: false, reason: "talking", lows };
    if (input.unfinished) return { close: false, reason: "unfinished", lows };
    if (input.timeLimit) return { close: true, reason: "time_limit", lows };
    if (this.gone) return { close: true, reason: "needs_to_go", lows };
    if (this.exclaimed) return { close: false, reason: "exclaimed", lows };
    if (lows >= 2) return input.elapsedMs >= input.minMs ? { close: true, reason: "low_energy", lows } : { close: false, reason: "minimum", lows };
    return { close: false, reason: "keep_chatting", lows };
  }
}

/** What a turned-down end_call answers. */
export function keepChattingRefusal(reason: CloseReason): string {
  if (reason === "talking" || reason === "unfinished") return "Not ended: they are still talking. Listen, and answer what they say.";
  return 'Not ended: the goal asks you to keep the conversation going, and they have not said they need to go. A short "okay" or "yeah" is not a goodbye.';
}

/**
 * The reply asked for once an end_call is turned down: take back a goodbye lightly if one was said, and ask one open,
 * specific question about something they said.
 */
export function keepChattingAsk(said: string | null): Record<string, unknown> {
  const about = said ? ` They said: ${JSON.stringify(said.slice(0, 160))}.` : "";
  return {
    type: "response.create",
    response: {
      instructions: `The goal asks you to keep the conversation going, so the call is still on.${about} If you just said goodbye, take it back lightly, such as "Oh wait, before you go". Then ask one open, specific question about something they said. Do not say goodbye. Stay in your current voice and persona. Do not claim to be a human or a real person.`,
    },
  };
}

/**
 * Follow-up 8b: what Bob is asked once they talk after his goodbye and the call is back on. Main's ask invited another
 * bye ("if nothing more is needed, say goodbye"); this one has him answer them and let them talk.
 */
export function answerAfterGoodbyeHuman(): Record<string, unknown> {
  return {
    type: "response.create",
    response: {
      instructions:
        "They started talking again after your goodbye, so the call is back on. Answer what they said in a few words of your own, and let them talk. Do not say bye again unless they say goodbye or that they need to go. Stay in your current voice and persona. Do not claim to be a human or a real person. Do not pitch.",
    },
  };
}

/** The prompt line for a call whose goal asks Bob to keep it going. */
export function keepChattingLine(keep: KeepChatting): string {
  const minutes = Math.round(keep.minMs / 60_000);
  const least = minutes > 0 ? ` and once about ${minutes} minute${minutes === 1 ? "" : "s"} have passed` : "";
  return `- The goal asks you to keep the conversation going. A one-word reply such as "Okay", "Yeah", or "Mm" is not a cue to close: ask an open, specific follow-up about something they said. Wrap up only when they clearly say they need to go, or after two low-energy replies in a row${least}.`;
}
