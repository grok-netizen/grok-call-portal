import { systemNote } from "./bob-human.js";

// A role they give Bob for a role-play, kept until they end it (call 71f526b0, the owner, person mode, all of #37's switches on).
// The owner asked Bob to play an agency rep calling a claims adjuster, and Bob played the angry customer instead ("Processes
// don't pay my deductible") until the owner corrected him. So a role they give is locked for the call: who Bob is, whom he is
// talking to, and whose side he is on, until they end it or give him another.
//
// BOB_ATTITUDE_ENABLED: the attitude block's role-play rule, a note with the role as it is given, a short reminder on
// each of their turns after it, and a note when a line of Bob's speaks as the customer while his role is not one.
// BOB_HUMAN_ENABLED: the in-call memory keeps the role with their facts. Every note is a note, not a reply: none adds a
// wait. Nothing here runs with both off.

export interface Role {
  /** Their words that gave it, as said. */
  words: string;
  /** Whom Bob plays, in their words with "my" said as "their": "an agency rep". Null when they did not say. */
  you: string | null;
  /** Whom he talks to in it: "a claims adjuster". Null when they did not say. */
  them: string | null;
  /** Whose side he is on, when they said: "the client's side". */
  side: string | null;
}

/** A role-play is being set up: "let's role-play", "pretend you're", "act as", "you play the". */
const CUE =
  /\b(?:role[- ]?play(?:ing)?|pretend(?:ing)?|act(?:ing)? (?:as|like)|play(?:ing)? (?:the )?(?:role|part)|you play|in character|scenario|mock call|practice call|let['’]?s (?:practice|rehearse|play|pretend|do (?:a|one)))\b/iu;

/** A role said again to put it right: "No, you're the agency rep, not the customer." */
const CORRECTION =
  /^(?:no|nope|wait|hold on|remember|again)\b|\bnot (?:the|an?|my|our)\b|\bsupposed to\b|\binstead\b|\bstay in (?:character|(?:the|your) role)\b/iu;

/** They end it: "stop the role-play", "break character", "you can be yourself again". */
const END =
  /\b(?:(?:stop|end|drop|quit|enough(?: with)?|done with|that['’]?s enough(?: of)?|no more)\s+(?:the |this |that |with the )?(?:role[- ]?play(?:ing)?|scenario|pretending|act(?:ing)?|scene|practice|game)|break(?:ing)? character|out of character|(?:go )?back to (?:normal|being (?:you|yourself|bob)|(?:the )?real (?:call|world|thing|life)|reality)|that['’]?s a wrap|drop the (?:role|act|character)|be (?:yourself|bob|you) again|you can (?:stop|drop) (?:pretending|playing|acting|the act)|end (?:of )?(?:the )?scene|scene['’]?s over|role[- ]?play['’]?s over|role[- ]?play is over)\b/iu;

/** A part in the scene: a phrase that starts like a noun's, up to where the sentence moves on. */
const PART = String.raw`((?:an?|the|my|our|your|his|her|their|some|this)\s+[\p{L}\p{N}'’ -]{1,60}?)`;
const UNTIL = String.raw`(?=\s+(?:calling|who|and|but|while|that|so|to|about|talking|speaking|on behalf|for|because|if|when|not|or)\b|\s*[,.;:!?]|\s*$)`;

const YOU = [
  new RegExp(String.raw`\b(?:pretend|imagine)\s+(?:to be|you(?:['’]re| are))\s+(?:the (?:role|part) of\s+)?${PART}${UNTIL}`, "iu"),
  new RegExp(String.raw`\bact(?:ing)?\s+(?:as|like)\s+${PART}${UNTIL}`, "iu"),
  new RegExp(
    String.raw`\byou(?:['’]re| are|['’]ll be| will be| can be| could be| be| play| get to be| get to play)(?:\s+(?:going to|gonna)\s+(?:be|play))?(?:\s+(?:playing|now|supposed to (?:be|play)|still))?\s+(?:the (?:role|part) of\s+)?${PART}${UNTIL}`,
    "iu",
  ),
  new RegExp(String.raw`\bplay(?:ing)?\s+(?:the (?:role|part) of\s+)?${PART}${UNTIL}`, "iu"),
];

const THEM = [
  new RegExp(String.raw`\b(?:calling|call|talking to|talk to|speaking (?:to|with)|on the phone with|phoning|dealing with)\s+${PART}${UNTIL}`, "iu"),
  new RegExp(String.raw`\b(?:I['’]m|I am|I['’]ll be|I will be|I play|I['’]ll play|me as)\s+(?:the (?:role|part) of\s+)?${PART}${UNTIL}`, "iu"),
];

const SIDE = /\bon\s+((?:my|our|your|his|her|their|the\s+[\p{L}' -]{1,30}?['’]s)\s+side)\b/iu;

/** Their own words for a part, said from Bob's side: "my agency" is "their agency". */
function fromBob(phrase: string): string {
  return phrase
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b(?:my|our)\b/giu, "their")
    .replace(/\bme\b/giu, "them");
}

function first(patterns: readonly RegExp[], text: string): string | null {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const part = match?.[1] ? fromBob(match[1]) : "";
    // A part is a few words at most, and never Bob himself ("you're you").
    if (part && part.split(" ").length <= 8 && !/^(?:your|the)\s+(?:self|bob)$/iu.test(part)) return part;
  }
  return null;
}

function said(text: string): string {
  return text.normalize("NFC").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * The role their line gives Bob, or null. A role needs a role-play to be set up ("let's role-play, you're..."), or
 * both parts given ("you're the agent and I'm the adjuster"). Once one is set, a line that puts it right gives it
 * again ("No, you're the agency rep, not the customer"). A tease is not a role: "You're a chat thing."
 */
export function roleGiven(text: string, current: Role | null = null): Role | null {
  const words = said(text);
  if (!words) return null;
  const you = first(YOU, words);
  const them = first(THEM, words);
  const sideMatch = words.match(SIDE);
  const side = sideMatch ? fromBob(sideMatch[1]) : null;
  const cue = CUE.test(words);
  const both = you != null && them != null && /\b(?:I['’]m|I am|I['’]ll be|I will be|I play|I['’]ll play)\b/iu.test(words);
  const putRight = current != null && (you != null || side != null) && (cue || CORRECTION.test(words) || side != null);
  if (!(cue && (you != null || them != null)) && !both && !putRight) return null;
  if (current && !cue && !both) {
    // Put right: what they did not say again stays as it was.
    return { words, you: you ?? current.you, them: them ?? current.them, side: side ?? current.side };
  }
  return { words, you, them, side };
}

/** They ended the role-play. */
export function roleEnded(text: string): boolean {
  return END.test(said(text));
}

/** A role Bob plays that is the customer's own: then "my deductible" is his line to say. */
const CUSTOMER_PART = /\b(?:customer|client|insured|policy ?holder|claimant|homeowner|driver|caller|patient|buyer|tenant|victim|member)s?\b/iu;

/** Words only the customer says of themself: "my deductible", "my car", "I'm the insured". */
const CUSTOMER_WORDS =
  /\b(?:my|our)\s+(?:own\s+)?(?:deductible|premiums?|car|truck|vehicle|house|home|roof|accident|payout|settlement|rental(?: car)?|repair bill|medical bills?)\b|\bI(?:['’]m| am)\s+(?:the|a|your)\s+(?:customer|client|insured|policy ?holder|claimant)\b/iu;

/** BOB_ATTITUDE_ENABLED: Bob's line speaks as the customer while the role he was given is not the customer's. */
export function slipsRole(line: string, role: Role | null): boolean {
  if (!role?.you || CUSTOMER_PART.test(role.you)) return false;
  return CUSTOMER_WORDS.test(said(line));
}

function sameRole(a: Role, b: Role): boolean {
  const fold = (part: string | null) => (part ?? "").toLowerCase().replace(/^(?:an?|the)\s+/u, "");
  return fold(a.you) === fold(b.you) && fold(a.them) === fold(b.them) && fold(a.side) === fold(b.side);
}

export type RoleChange = "set" | "changed" | "kept" | "ended";

/** The call's role-play: the role they gave Bob, kept until they end it. */
export class RoleLock {
  private current: Role | null = null;

  /** Their final line. What it did to the role: set one, changed it, kept it as it was, or ended it. Null with none. */
  hear(text: string): RoleChange | null {
    const given = roleGiven(text, this.current);
    if (given) {
      const was = this.current;
      this.current = given;
      if (!was) return "set";
      return sameRole(was, given) ? "kept" : "changed";
    }
    if (!this.current) return null;
    if (roleEnded(text)) {
      this.current = null;
      return "ended";
    }
    return "kept";
  }

  role(): Role | null {
    return this.current;
  }
}

function you(role: Role): string {
  return role.you ?? "the part they gave you";
}

/** Who Bob is in it, whom he talks to, and whose side he is on, in one clause. Unsaid, his side is his role's own. */
export function roleClause(role: Role): string {
  const talking = role.them ? `, talking to ${role.them}` : "";
  const side = role.side ? `, on ${role.side}` : role.them ? ", on your own side, not theirs" : "";
  return `you are ${you(role)}${talking}${side}`;
}

/** BOB_ATTITUDE_ENABLED: the role as it is given or changed. */
export function roleNote(role: Role): Record<string, unknown> {
  const other = role.them ?? "the other side";
  return systemNote(
    `Role-play: they gave you a role, in their words: ${JSON.stringify(role.words)}. Keep it until they end it or give you another: ${roleClause(role)}. Speak only as ${you(role)}: never as ${other} or anyone else in the scene, such as a customer they mention. It is pretend: the goal, the authority, and the identity and honesty rules still hold.`,
  );
}

/** BOB_ATTITUDE_ENABLED: on each of their turns while it lasts, the role, short. */
export function roleKeptNote(role: Role): Record<string, unknown> {
  return systemNote(`Still in the role-play: ${roleClause(role)}. Stay in it until they end it.`);
}

/** BOB_ATTITUDE_ENABLED: they ended it. */
export function roleEndNote(): Record<string, unknown> {
  return systemNote("They ended the role-play. You are yourself again, back on this call's goal.");
}

/** BOB_ATTITUDE_ENABLED: Bob's last line spoke as the customer, and his role is not the customer. */
export function roleSlipNote(role: Role): Record<string, unknown> {
  return systemNote(`Your last line spoke as the customer, not as your role. Step back into it now: ${roleClause(role)}.`);
}

/** BOB_HUMAN_ENABLED: the role, as the in-call memory says it. */
export function roleMemoryLine(role: Role): string {
  return `The role they gave you for a role-play, kept until they end it: ${roleClause(role)}. Their words: ${JSON.stringify(role.words)}.`;
}
