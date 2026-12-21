import { vietnameseLegalOption, vietnameseMenuChoice } from "./phone-tree-vi.js";

export type PhoneTreeCue = "hold" | "menu" | "person" | "voicemail";

/** Continuous inbound audio with no pause is treated as hold music. */
export const PHONE_TREE_HOLD_BURST_MS = 10_000;
export const PHONE_TREE_HOLD_QUIET_MS = 700;

const MENU_ACTION = [
  /\bpress\b/,
  /\benter your\b/,
  /\bplease enter\b/,
  /\bkeypad\b/,
  /\bdial\b/,
  /\bsay or press\b/,
  /\bplease say\b/,
  /\bsay your\b/,
  /\bstate your\b/,
  /\btell me\b/,
  /\bwhat is your\b/,
  /\byes or no\b/,
  /\bfor english\b/,
  /\bpara espa[nñ]ol\b/,
];

const MENU_SOFT = [/\bmain menu\b/, /\bmenu option/];

const HOLD = [
  /\bplease (?:continue to )?hold\b/,
  /\bcontinue holding\b/,
  /\bhold music\b/,
  /\byour call is (?:very )?important\b/,
  /\bestimated wait\b/,
  /\bwait time\b/,
  /\bplease wait\b/,
  /\btransfer you\b/,
  /\btransfer your call\b/,
  /\banswered in the order\b/,
  /\ball of our representatives\b/,
  /\ball (?:of )?(?:our )?(?:agents|representatives|associates|specialists) (?:are )?(?:currently )?(?:busy|assisting|helping)\b/,
  /\bnext available (?:representative|agent|associate)\b/,
  /\bthank you for (?:your )?patience\b/,
  /\bthank you for holding\b/,
  /\bplease (?:stay|remain) on the line\b/,
  /\bremain on the line\b/,
  /\bwe will be with you\b/,
  /\bsomeone will be with you\b/,
  /\bhighest (?:call )?volume\b/,
];

const BARE_GREETING = /^(?:hi|hello|hey)(?: there)?[.!?]*$/;

/** A recorded queue, not a person saying "please hold" while they look something up. */
const QUEUE_RECORDING = [
  /\banswered in the order\b/,
  /\bestimated wait\b/,
  /\bwait time\b/,
  /\ball of our representatives\b/,
  /\byour call is (?:very )?important\b/,
  /\bnext available\b/,
  /\ball (?:of )?(?:our )?(?:agents|representatives|associates|specialists) (?:are )?(?:currently )?(?:busy|assisting|helping)\b/,
  /\bhighest (?:call )?volume\b/,
];

const CALLER_QUESTION = [
  /\bhow (?:can|may) i (?:help|assist)\b/,
  /\bwho am i speaking with\b/,
  /\bcan i get\b/,
  /\bwhat(?:'s| is) the\b/,
  /\bare you calling about\b/,
];

const FIRST_PERSON = [/\bi(?:'ve| have) got\b/, /\bi can\b/, /\bi(?:'m| am) looking\b/];

const AD_WORDING = [
  /\bdid you know\b/,
  /\bvisit\b/,
  /\.com\b/,
  /\bapp\b/,
  /\bonline\b/,
  /\bwebsite\b/,
  /\bprivacy\b/,
];

const PERSON = [
  /\bhow (?:can|may) i (?:help|assist)\b/,
  /\bwhat can i (?:do|help)\b/,
  /\bmy name is\b/,
  /\bspeaking\b/,
  /^(?:hi|hello|hey)(?: there)?[.!?]*$/,
];

const NOT_A_NAME = new Set([
  "the",
  "our",
  "your",
  "claims",
  "billing",
  "customer",
  "service",
  "support",
  "automated",
  "system",
  "menu",
  "department",
  "insurance",
  "representative",
  "agent",
]);

const RECORDING = [
  /\bthank you for calling\b/,
  /\bplease listen\b/,
  /\bmenu options have changed\b/,
  /\bthis call may be (?:monitored|recorded)\b/,
  /\bautomated (?:system|attendant|menu)\b/,
  /\bto better (?:serve|assist)\b/,
];

const MAILBOX_GREETING = /\bleave (?:me )?a message\b|\bafter the (?:tone|beep)\b/;
const NOT_A_MAILBOX = /\bpress\b|\bhold\b|\bstay on the line\b/;
/**
 * BOB_SMOOTH_ENABLED: a mailbox greeting in more of its wordings, which read as a menu before (a review of this branch):
 * "leave us a message", "leave your name and number", "unable to take your call", "not available right now".
 */
const MAILBOX_GREETING_WIDE = [
  /\bleave (?:me |us |him |her |them )?(?:a |your )?(?:brief |short |quick |detailed )?(?:message|voice ?mail)\b/,
  /\b(?:at|after) the (?:tone|beep)\b/,
  /\bleave your name and (?:phone )?number\b/,
  /\b(?:unable|not able) to (?:take|answer|get to) your call\b/,
  /\bcan'?t (?:take|answer|get to) your call\b/,
  /\bnot available (?:right now|at the moment|to take your call)\b/,
];
/** BOB_SMOOTH_ENABLED: "or leave a message", "to leave us a message": an option, not the greeting, as the narrow rule has it. */
const MAILBOX_OPTION_WIDE = /\b(?:or|to) leave (?:me |us )?(?:a |your )?(?:brief |short |quick )?(?:message|voice ?mail)\b/;

/** A looping closed-office recording can end the call before the duration cap. */
export const CLOSED_OFFICE =
  /\b(?:we are|we're|office is) (?:currently )?closed\b|\boutside (?:of )?(?:our )?(?:normal )?business hours\b/;

function matches(patterns: RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * Words between "this is" and "calling" that are no part of who is speaking: a question, a remark about the caller,
 * thanks, or what the caller is told to stop ("This is Dana, stop calling me.", "This is Dana whose calling").
 */
const NOT_THE_SPEAKER =
  "who|whos|who's|whose|whom|what|why|where|when|how|are|is|am|i|we|you|your|not|if|so|but|anyone|anybody|someone|somebody|nobody|he|she|him|her|they|it|thanks|thank|for|hi|hello|hey|stop|quit|please|keep|sorry|wrong";
/** The end of a word, for letters of any alphabet: "hi" is not the start of "Hiền", nor "so" of "So-yeon". */
const WORD_END = String.raw`(?![\p{L}\p{M}\p{N}-])`;
/**
 * A word of the speaker's name or office: "Mike", "José", "Lee's", "AT&T", "24", a title ("Dr."), an initial ("D."),
 * letters with periods ("U.S."), or the "&" a firm's name is written with ("Smith & Sons"). No comma, and no other word
 * that ends in a period, so neither a clause nor a sentence is crossed.
 */
const SPEAKER_WORD = String.raw`(?!(?:${NOT_THE_SPEAKER})${WORD_END})(?:(?:dr|mr|mrs|ms|st)\.|(?:\p{L}\.){1,4}|[\p{L}\p{N}][\p{L}\p{M}\p{N}'&-]*|&)`;
/** How an announcement greets the one it called, and the sound a transcript may write before it gets going. */
const GREETING_WORD = "hi|hello|hey|yes|greetings|good day|(?:good )?(?:morning|afternoon|evening)|um|uh";
/**
 * Where an announcement names its speaker: at the start of a sentence, after its greeting if it has one, with the name
 * of the one it called if it says it ("Hi Alex, this is ...", "Good morning. This is ...", "Hi - this is ..."), or
 * straight after a greeting anywhere in a transcript with no punctuation. Not in the middle of what someone is saying
 * ("I think this is Mike calling about the roof", "Oh, this is the agency calling again").
 */
const SPEAKER_NAMED_AT = String.raw`(?:(?:^|[.!?] )(?:(?:${GREETING_WORD})(?: there| again)?(?: (?!(?:${GREETING_WORD}|this)${WORD_END})${SPEAKER_WORD}){0,3}(?:[,.!…]|\.{3}| [-–—])? ){0,3}|\b(?:${GREETING_WORD})(?: there)?,? )this is(?: ${SPEAKER_WORD}){1,6}`;
/**
 * The speaker names themselves as the one calling, in one clause: "this is Mike calling", "This is Dr. Lee's office
 * calling to confirm". Or the line is cut at "calling", with the comma or period a transcript put after the name ("Hi,
 * this is Mike, calling"): no one's own line ends there.
 */
const SPEAKER_NAMED_CALLING = new RegExp(String.raw`${SPEAKER_NAMED_AT}(?: calling\b|[,.] calling[^\p{L}\p{N}]*$)`, "u");
/** What a call is about, as the one who made it says it: "from the caller", "about your renewal", "with an update". */
const CALLING_TOPIC = String.raw`from|on behalf of|regarding|in regards?|because|about (?:your|you|an?|the|our)|with (?:an?|some|important|your)`;
/** And what it is for: "to let you know", "to confirm your visit". Not "to the back office". */
const CALLING_TO = String.raw`to (?!(?:the|my|our|an?|that|this|them|him|her|it)\b)\p{L}+`;
/** The speaker is the one calling, said in a sentence that is not a question. */
const SPEAKER_SAYS_CALLING = [
  // The name and "calling" split by a transcript's comma or period: "This is Mike. Calling from the caller."
  new RegExp(String.raw`${SPEAKER_NAMED_AT}[,.] calling (?:from|on behalf of)\b`, "u"),
  new RegExp(String.raw`\b(?:i am|i'm|we are|we're) (?:just )?calling (?:${CALLING_TOPIC}|${CALLING_TO})\b`, "u"),
  // What a rep back on the line was doing is said in the past too ("I was calling to check with the adjuster"): only
  // what the call is about makes the past tense a caller's.
  new RegExp(String.raw`\b(?:i was|we were) (?:just )?calling (?:${CALLING_TOPIC})\b`, "u"),
  // The speaker is doing it now: "I'm returning your call", "this is Dana, returning your call", "Returning your call
  // from earlier". Not what a mailbox, or anyone, promises or is sorry about: "I'll be returning your call as soon as
  // I can", "I look forward to returning your call", "Sorry for the delay in returning your call".
  /(?:\b(?:i'm|i am|we're|we are) (?:just |only )?|(?:^|[,.!?;] ))returning your call\b/,
];
/**
 * Words a speech menu puts in the caller's mouth: "You can say things like, I'm calling about a claim", "For example,
 * I'm calling to make a payment". The sentence quotes what to say; its speaker is not the one calling.
 */
const WORDS_TO_SAY = /\b(?:say(?:ing)?|for example|such as|something like|things like)\b[^.?!]*\bcalling\b/;
/** The name between "this is" and "calling". */
const SPEAKER_CALLING_NAME = new RegExp(String.raw`\bthis is((?: ${SPEAKER_WORD}){1,6})(?: calling\b|[,.] calling\b)`, "u");
/** A word that starts a name without being it: "the" Owner Agency, "Dr." Lee. */
const NAME_LEAD = /^(?:the|an?|dr\.|mr\.|mrs\.|ms\.|st\.)$/;
/** Who is there, or what the call is about, asked of the caller, with or without the mark: "Who's calling", "Who is this?" */
const ASKS_WHO = /\b(?:who(?:'s| is) (?:calling|this|speaking)|what(?:'s| is) this (?:regarding|about|in regards? to))\b/;
/**
 * Leave to speak, which a recording gives no one: "This is Mike, go ahead.", "Go ahead, I'm listening." Not its "go
 * ahead and give us a call", whatever a transcript does with the commas.
 */
const GIVES_LEAVE = /\bgo (?:right )?ahead\b(?! (?:and|with|to|by)\b)/;
/**
 * A question put to whoever is on the line, by its own words: "are you there", "can you hear me", "what do you need".
 * Where it stands in the sentence, and whether a transcript put a comma before it, says nothing.
 */
const ASKS_SOMETHING =
  /\b(?:who|whom|whose|what|when|where|why|how|which)\b|\b(?:am|is|are|was|were|do|does|did|can|could|will|would|shall|should|may|might|have|has|had) (?:you|i|we|they|he|she|it|there|this|that|anyone|anybody|someone|somebody)\b/;
/** What a recording's own name is followed by in the same breath: who they are with, or that it is them again. */
const WITH_WHOM = /^(?:with|from|at|of|over at|here|again|calling)\b/;
/**
 * Someone saying who is speaking, where it ends what is said: "Mike speaking.", "this is Mike Johnson speaking",
 * "front desk speaking". Not a recording's "I look forward to speaking soon", "thanks for speaking with us", or
 * "thank you for the time we have been speaking": the word before it is read whole.
 */
const SAYS_WHO_SPEAKS = /(?<![\p{L}\p{M}.'-])(?!(?:to|of|for|about|be|been|is|are|am|was|were|not|keep|by|from|in|on|after|before|while|when|and|or)\b)[\p{L}.'-]{2,} speaking(?=[,.!?;]|$)/u;
/** A phone number as a transcript writes it: "555-0100", "(713) 555 0100", "713555-0100". */
const PHONE_DIGITS = String.raw`\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}`;
/** A number left to call back: "call us back at 555-0100", "you can reach us at ...", "Again, that's 555-0100". */
const CALLBACK_NUMBER = [
  new RegExp(String.raw`\b(?:call|reach|contact) (?:us|me|our office|the office) (?:back )?(?:at|on)\b[^.?!]{0,60}?${PHONE_DIGITS}`),
  new RegExp(String.raw`\bagain,? that(?:'s| is)\b[^.?!]{0,30}?${PHONE_DIGITS}`),
];
/** A sign-off: "have a blessed day", "have a great day". */
const SIGN_OFF = /\bhave a (?:blessed|great|good|nice|wonderful|lovely|pleasant) (?:day|evening|night|weekend|one|rest of your (?:day|week))\b/;
/** A sign-off is an announcement's only after this many words of the speaker's own: "Okay, thanks, have a great day" is a person's. */
const SIGN_OFF_AFTER_WORDS = 6;
/** A question that waits for the caller's answer, which a one-way announcement never asks: "How can I help you?" */
const WAITS_FOR_THE_CALLER = [
  /\bhow (?:can|may|could) (?:i|we) (?:help|assist|direct)\b/,
  /\b(?:can|may|could) i help you\b/,
  /\bwho am i speaking (?:with|to)\b/,
  /\bwhat can (?:i|we) (?:do|help)\b/,
];
/** The most of a line the announcement readers look at. A recording says who is calling long before this. */
const ANNOUNCEMENT_MAX_CHARS = 4_000;

/** A line as the announcement readers take it: one case, plain apostrophes, single spaces. */
function announcementText(text: string): string {
  return text.normalize("NFC").replace(/[‘’ʼ]/g, "'").replace(/\s+/g, " ").trim().toLowerCase().slice(0, ANNOUNCEMENT_MAX_CHARS);
}

/** A line's sentences. A title, an initial, or "a.m." ends none. */
function sentencesOf(value: string): string[] {
  return value.split(/(?<!(?<![\p{L}\p{M}\p{N}])(?:dr|mr|mrs|ms|st|no|ext|a\.m|p\.m|\p{L})\.)(?<=[.!?])\s+/u);
}

/** What a line states rather than asks, as one text. */
function statedIn(value: string): string {
  return sentencesOf(value)
    .filter((sentence) => !sentence.endsWith("?"))
    .join(" ");
}

function saysSpeakerIsCalling(value: string): boolean {
  // "This is Mike calling" names its speaker whatever mark a transcript ends it with, a question mark included.
  if (SPEAKER_NAMED_CALLING.test(value)) return true;
  // What it states of its own, not the words a menu tells the caller to say.
  const own = sentencesOf(value)
    .filter((sentence) => !sentence.endsWith("?") && !WORDS_TO_SAY.test(sentence))
    .join(" ");
  return matches(SPEAKER_SAYS_CALLING, own);
}

/**
 * Call b3d73233 ("Hi, this is Mike calling from the caller. ..."): the speaker is the one calling, which no one who
 * answers a phone says of themselves: "this is Mike calling", "This is Dr. Lee's office calling to confirm", "I'm calling
 * from", "we're calling about your renewal", "returning your call". The line's first words alone are enough.
 *
 * Not so: a line that asks how it can help, which waits for the caller; a question or a remark about who is calling
 * ("Who's calling?", "Are you calling about a claim?", "This is Dana, calling about a claim", "Oh, this is the agency
 * calling again."); what the caller is told ("This is Dana, stop calling me."); and what a rep is doing on the call
 * ("I'm calling the adjuster now", "I'm calling for my supervisor").
 */
export function speakerIsCalling(text: string): boolean {
  const value = announcementText(text);
  return value !== "" && !matches(WAITS_FOR_THE_CALLER, value) && saysSpeakerIsCalling(value);
}

/**
 * Call b3d73233: who a line says is calling, when it names them ("Hi, this is Mike calling from the caller." is
 * "mike"; "This is Dr. Lee's office calling to confirm" is "dr. lee's office"). Null when no one is, or no name is given.
 */
export function callingSpeaker(text: string): string | null {
  const value = announcementText(text);
  if (!saysSpeakerIsCalling(value)) return null;
  return SPEAKER_CALLING_NAME.exec(value)?.[1]?.trim() || null;
}

/**
 * Call b3d73233: `text` gives `speaker` (callingSpeaker) as its own name again: "Again, this is Mike with The Owner
 * Agency.", "This is Mike. Thanks and have a blessed day." A recording that names its speaker once more is that
 * recording still. Someone else's name, a question about the name, or no name is not it; and nor is the same name on
 * a line that waits for the caller ("Hello, this is Mike. How can I help you?"), which is Mike picking up: no recording
 * asks how it can help.
 */
export function namesSpeaker(text: string, speaker: string): boolean {
  const words = speaker.split(" ");
  const first = words.findIndex((word) => !NAME_LEAD.test(word));
  if (first < 0) return false;
  const name = escapeForPattern(words[first]);
  // What the speaker's name goes on with, when it is more than a word: "office" of "Dr. Lee's office".
  const further = words.slice(first + 1).join(" ");
  const value = announcementText(text);
  // The name as it is given, after at most a title or an article: not "Mike's assistant", and not "Dana and Mike is out".
  const given = String.raw`\b(?:this is|it's|it is|my name is)(?: (?:the|an?|dr\.|mr\.|mrs\.|ms\.|st\.))? ${name}`;
  const again = new RegExp(String.raw`${given}(?![\p{L}\p{M}\p{N}'-])`, "gu");
  if (!value.match(again)) return false;
  // That name, given so, saying it is the one speaking, where it ends what is said ("this is In-ho speaking", "this is
  // In-ho. Speaking."), for a name SAYS_WHO_SPEAKS cannot read: one of the words it refuses or one that begins with one
  // ("To", "In-ho"), or one with a sign or a number in it ("Studio 54"). Not a recording's own "we look forward to
  // speaking" when its speaker is "To".
  const speaking = new RegExp(String.raw`${given}${further ? `(?: ${escapeForPattern(further)})?` : ""}\.? speaking(?=[,.!?;]|$)`, "u");
  // A line that waits for the caller, asks who is there, gives them leave to speak, or says who is speaking is someone
  // picking up, whoever's name is in it.
  if (matches(WAITS_FOR_THE_CALLER, value) || ASKS_WHO.test(value) || SAYS_WHO_SPEAKS.test(value) || speaking.test(value) || GIVES_LEAVE.test(value)) return false;
  // So is a line with a question of its own beside the name, in another sentence ("This is Mike. Who's calling?") or
  // in the same one, wherever a transcript puts its commas ("This is Mike, who's calling?", "This is Mike are you
  // there?", "Are you there, this is Mike?").
  return !sentencesOf(value).some((sentence) => sentence.endsWith("?") && asksOfItsOwn(sentence, again, further));
}

function escapeForPattern(word: string): string {
  return word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * `sentence`, which a transcript ended with a question mark, asks something of its own. Not when all it has is the
 * speaker's name and who they are with, which is the recording's own line whatever mark it got ("Again, this is Mike
 * with the caller?"). Anything else in it is the question: words that ask ("are you there"), anything past the
 * clause with the name in it, or what follows the name with no comma between ("This is Mike right?").
 */
function asksOfItsOwn(sentence: string, again: RegExp, further: string): boolean {
  const named = [...sentence.matchAll(again)].at(-1);
  if (!named) return true;
  if (ASKS_SOMETHING.test(sentence) || afterTheName(sentence, again) !== "") return true;
  let rest = sentence.slice(named.index + named[0].length).trimStart();
  if (further && rest.startsWith(further)) rest = rest.slice(further.length);
  // From its first word on: marks alone say nothing.
  const said = /[\p{L}\p{N}].*/su.exec(rest)?.[0];
  return said != null && !WITH_WHOM.test(said);
}

/** What `sentence` says past the clause with the speaker's name in it, or all of it when the name is not in it. */
function afterTheName(sentence: string, again: RegExp): string {
  const clauses = sentence.split(/(?<=[,;:])\s+/);
  return clauses.slice(clauses.map((clause) => clause.match(again) != null).lastIndexOf(true) + 1).join(" ");
}

/** A line's sentences as written, cut where sentencesOf cuts them: a title or an initial ends none. */
const SENTENCE_END = /(?<!(?<![\p{L}\p{M}\p{N}])(?:dr|mr|mrs|ms|st|no|ext|a\.m|p\.m|\p{L})\.)(?<=[.!?])\s+/iu;
/** Where a line may give a name: "this is", "it's", "my name is". */
const NAME_INTRO = /\b(?:this\s+is|it[\u2018\u2019\u02bc']s|it\s+is|my\s+name\s+is)\b/iu;

/**
 * `text` without the words that give the recording's own speaker's name again: what is left for the tree to read.
 * A sentence with the name in it keeps what follows the last clause that has it ("Again, this is Mike with The Owner
 * Agency, press 1 to speak with a live agent." leaves "press 1 ..."), and what comes ahead of the name when that is a
 * key or an answer a menu asks for ("... please say yes or no. Again, this is Dr. Lee's office."): anything else ahead
 * of it is the name's own lead-in ("Again,", "Hi,"). Any other sentence stays whole. Sentences are cut as namesSpeaker
 * cuts them, so a title ends none ("Dr. Lee's office").
 */
export function withoutSpeakerName(text: string, speaker: string): string {
  return text
    .trim()
    .split(SENTENCE_END)
    .map((sentence) => {
      if (!namesSpeaker(sentence, speaker)) return sentence;
      const ahead: string[] = [];
      let past: string[] = [];
      let named = false;
      for (const clause of sentence.split(/(?<=[,;:])\s+/)) {
        if (namesSpeaker(clause, speaker)) {
          // Of the first clause with the name, what it has before any words that could give one.
          const intro = clause.search(NAME_INTRO);
          if (!named && intro > 0) ahead.push(clause.slice(0, intro).trim());
          named = true;
          past = [];
        } else if (named) past.push(clause);
        else ahead.push(clause);
      }
      const asked = ahead.join(" ");
      return [isMenuActionLine(asked) ? asked : "", ...past].filter(Boolean).join(" ");
    })
    .filter(Boolean)
    .join(" ");
}

/**
 * Call b3d73233 ("Hi, this is Mike calling from the caller. We hope you are well. ... you can call us back at
 * 555-0100. Again, that's 555-0100. Thanks and have a blessed day."): a one-way announcement, which a recording
 * plays and no one who answers a phone says. Its speaker is the one calling (speakerIsCalling); or, in what it states
 * and not what it asks, it leaves a phone number to call back; or, after something of its own to say and with nothing
 * asked, it signs off.
 *
 * Not one: a line that asks how it can help, which waits for the caller ("... How can I help you?"); a time to call
 * back, or a callback with no number ("Can you call us back at 5?", "Just give us a call"); a short goodbye ("Okay,
 * thanks, have a great day"); and a front desk's own pickup ("Hi, this is Kendall at the front desk.").
 */
export function isOneWayAnnouncement(text: string): boolean {
  const value = announcementText(text);
  if (!value || matches(WAITS_FOR_THE_CALLER, value)) return false;
  if (saysSpeakerIsCalling(value) || matches(CALLBACK_NUMBER, statedIn(value))) return true;
  if (value.includes("?")) return false;
  const signOff = SIGN_OFF.exec(value);
  return signOff != null && value.slice(0, signOff.index).split(/[^\p{L}\p{N}']+/u).filter(Boolean).length >= SIGN_OFF_AFTER_WORDS;
}

function namedPerson(text: string, smooth = false): boolean {
  const match = text.match(/\bthis is ([a-z][a-z.'-]{1,20})\b/);
  if (!match || !couldBeName(match[1], smooth)) return false;
  return text.split(" ").length <= 8;
}

export function normalizePhoneTreeLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** A menu that asks for a key or a spoken answer. Hold ads are not this. */
export function isMenuActionLine(text: string): boolean {
  return matches(MENU_ACTION, normalizePhoneTreeLine(text));
}

/** Hold, transfer, or queue wording. Short unknown lines are not this. */
export function isExplicitHoldLine(text: string): boolean {
  return matches(HOLD, normalizePhoneTreeLine(text));
}

/** Recorded queue copy. A rep's "please hold" or "let me transfer you" is not this. */
export function isQueueRecordingLine(text: string): boolean {
  return matches(QUEUE_RECORDING, normalizePhoneTreeLine(text));
}

/**
 * PHONE_TREE_HOLD_FIX_ENABLED: "Thank you." or "Thank you for calling the Conde office.", a greeting that opens a
 * menu. A queue's "thank you for holding" or "your call is important" is not this, and neither is a long line.
 */
export function isShortThanks(text: string): boolean {
  const value = normalizePhoneTreeLine(text);
  if (!/^(?:thank you|thanks)\b/.test(value) || matches(HOLD, value) || matches(QUEUE_RECORDING, value)) return false;
  return value.split(" ").length <= 12;
}

/**
 * PHONE_TREE_HOLD_FIX_ENABLED: a menu's last option is to wait: "For all other inquiries, please stay on the line",
 * "or remain on the line for the operator". A plain "please stay on the line" and queue copy are holds.
 */
export function isStayOption(text: string): boolean {
  const value = normalizePhoneTreeLine(text);
  if (matches(QUEUE_RECORDING, value)) return false;
  return /\b(?:for|or|otherwise|if)\b[^.?!]*\b(?:stay|remain) on the line\b/.test(value) || /\b(?:stay|remain) on the line (?:for|to)\b/.test(value);
}

/** Spanish words that ask for a key: "Para hablar con Raul Conde, oprima tres." */
const SPANISH_KEY = /\b(?:oprima|presione|pulse|marque|teclee)\b/;

/**
 * PHONE_TREE_HOLD_FIX_ENABLED: a line heard on hold that is a menu to answer. A sentence asks for a key or an answer
 * ("To reach Raul Conde, press three", "para ... oprima tres"), and no sentence is queue copy that offers only the
 * queue ("All of our representatives are busy", "your call is important, press 1 for a callback"). A key for a live
 * person ("for the next available representative, press zero") is an option, not queue copy.
 */
export function releasesHold(text: string): boolean {
  const sentences = finishedSentences(text, true);
  const asks = sentences.some((sentence) => isMenuActionLine(sentence) || SPANISH_KEY.test(normalizePhoneTreeLine(sentence)));
  return asks && !sentences.some((sentence) => isQueueRecordingLine(sentence) && liveKeyOffers(sentence, true).length === 0);
}

/** "Hello?" from a conversational IVR. A named person is not this. */
export function isBareGreeting(text: string): boolean {
  return BARE_GREETING.test(normalizePhoneTreeLine(text));
}

/** A queue recording or a hold advertisement. These stay on hold. */
export function isHoldAdvertisement(text: string): boolean {
  const value = normalizePhoneTreeLine(text);
  return matches(RECORDING, value) || matches(AD_WORDING, value);
}

function isStrongCallerQuestion(value: string): boolean {
  return matches(CALLER_QUESTION, value);
}

function isCallerQuestion(value: string): boolean {
  if (isStrongCallerQuestion(value)) return true;
  return value.includes("?") && /\b(?:you|your)\b/.test(value);
}

/**
 * The word after "this is" or "my name is" could be a name. BOB_SMOOTH_ENABLED (`smooth`): "an", "not", "to", "important",
 * and the rest of NOT_A_PERSON are not ("This is an automated message", "This is to inform you"), and nor is a word of
 * one or two letters.
 */
function couldBeName(word: string, smooth: boolean): boolean {
  if (NOT_A_NAME.has(word)) return false;
  return !smooth || (word.length >= 3 && !NOT_A_PERSON.has(word));
}

function hasLiveName(value: string, smooth = false): boolean {
  // Call b3d73233: "this is Mike calling from ..." names a recording's speaker, not someone who answered.
  if (isOneWayAnnouncement(value)) return false;
  const named = value.match(/\b(?:this is|my name is) ([a-z][a-z.'-]{1,20})\b/);
  if (named && couldBeName(named[1], smooth)) return true;
  const speaker = value.match(/\b([a-z][a-z.'-]{1,20}) speaking\b/);
  return Boolean(speaker && !NOT_A_NAME.has(speaker[1]) && !/\bautomated\b/.test(value));
}

/**
 * A name or a clear question ends a hold even inside a thank-you or an ad.
 * Recorded queue wording still wins. Ads suppress only the weaker signals.
 * `smooth` is BOB_SMOOTH_ENABLED: a recording's "this is an automated message" names no one.
 */
export function shouldLeaveHold(text: string, strict = false, smooth = false): boolean {
  if (isNonSpeechTranscript(text) || isBareGreeting(text) || isQueueRecordingLine(text)) return false;
  // Call b3d73233: a one-way announcement is a recording's, whatever name or question is in it.
  if (isOneWayAnnouncement(text)) return false;
  const value = normalizePhoneTreeLine(text);
  if (isStrongCallerQuestion(value) || hasLiveName(value, smooth)) return true;
  if (isMenuActionLine(text) || isExplicitHoldLine(text) || isHoldAdvertisement(text)) return false;
  if (strict) return false;
  if (isCallerQuestion(value)) return true;
  return matches(FIRST_PERSON, value);
}

export type ShortHoldCue = "question" | "name" | "greeting" | "other";

/** A short line that can count toward leaving hold. Ads, thanks, and "one moment" do not. `smooth` as in shouldLeaveHold. */
export function shortHoldCue(text: string, smooth = false): ShortHoldCue | null {
  if (isNonSpeechTranscript(text) || isQueueRecordingLine(text) || isMenuActionLine(text) || isOneWayAnnouncement(text)) return null;
  const value = normalizePhoneTreeLine(text);
  if (isStrongCallerQuestion(value)) return "question";
  if (hasLiveName(value, smooth)) return "name";
  if (isExplicitHoldLine(text) || isHoldAdvertisement(text) || /\b(?:thank you|one moment)\b/.test(value)) return null;
  if (isBareGreeting(text)) return "greeting";
  if (isCallerQuestion(value)) return "question";
  return "other";
}

/**
 * Hold music and non-speech captions. A line with any real word is speech.
 * Used so "[noise]" does not count as a caller turn.
 */
export function isNonSpeechTranscript(text: string): boolean {
  let value = text.trim().toLowerCase();
  if (!value) return true;
  value = value.replace(
    /\[(?:noise|music|silence|blank_audio|inaudible|background(?: noise)?|hold music|laughter|crosstalk)\]|\((?:noise|music|silence|inaudible|background(?: noise)?|hold music)\)/g,
    " ",
  );
  value = value.replace(/\b(?:hold music|background noise|noise|music|silence|inaudible)\b/g, " ");
  return !/[a-z0-9]/.test(value);
}

/** A whole line that is one aside about saying nothing: "(stays silent)", "*waits*", "[no answer]". */
const QUIET_ASIDE =
  /^[[(<*]+[^\])>*]*\b(?:silen(?:ce|t|tly)|pause[sd]?|pausing|quiet(?:ly)?|wait(?:s|ed|ing)?|no (?:response|answer|reply|speech))\b[^\])>*]*[\])>*]+[.!…]*$/;

/**
 * An assistant line that only captions saying nothing: "Silence.", "[silence]", "(no response)",
 * "[pause]", "(stays silent)", or dots. Only the whole line counts. "Silence is golden" and "I'll
 * stay silent" are speech, and so is a bare "Pause.", which can answer a menu.
 */
export function isNonSpeechPlaceholder(text: string): boolean {
  let value = text.trim().toLowerCase();
  if (!value) return false;
  if (QUIET_ASIDE.test(value)) return true;
  value = value.replace(
    /[[(<*]\s*(?:silence|silent|pause|no response|no speech|inaudible|blank_audio|noise|music)\s*[.!…]*\s*[\])>*]/g,
    " ",
  );
  value = value.replace(/\bsilence\b/g, " ");
  return !/[\p{L}\p{N}]/u.test(value);
}

/**
 * A personal mailbox greeting, not an IVR option.
 * "Press 3 to leave a voicemail" and "that option is not available" are not this.
 * `smooth` is BOB_SMOOTH_ENABLED: "leave us a message", "leave your name and number", and "unable to take your call" are
 * a mailbox greeting too.
 */
export function isMailboxGreeting(text: string, smooth = false): boolean {
  const value = normalizePhoneTreeLine(text);
  if (!value || NOT_A_MAILBOX.test(value) || matches(MENU_ACTION, value) || matches(HOLD, value)) return false;
  const option = smooth ? MAILBOX_OPTION_WIDE : /\b(?:or|to) leave (?:me )?a message\b/;
  if (option.test(value) && !/\bafter the (?:tone|beep)\b/.test(value)) return false;
  return smooth ? matches(MAILBOX_GREETING_WIDE, value) : MAILBOX_GREETING.test(value);
}

/**
 * Voicemail is checked before a person, so a mailbox greeting is not a live rep.
 * A person is checked before hold and recording phrases, so "thank you for calling,
 * my name is Sarah, how can I help" is a person. Unknown text is "menu" only
 * while the call is still navigating; a hold ignores that fallback.
 * Call b3d73233: a one-way announcement ("Hi, this is Mike calling from ...") is a recording to listen through, a
 * hold, before any person check, and a key it asks for is still a menu's.
 */
export function classifyPhoneTreeLine(text: string, smooth = false): PhoneTreeCue {
  const value = normalizePhoneTreeLine(text);
  if (!value) return "hold";
  if (isMailboxGreeting(value, smooth)) return "voicemail";
  if (isOneWayAnnouncement(text)) return matches(MENU_ACTION, value) ? "menu" : "hold";
  if (matches(PERSON, value) || namedPerson(value, smooth)) return "person";
  if (matches(MENU_ACTION, value)) return "menu";
  if (matches(HOLD, value) || matches(RECORDING, value)) return "hold";
  if (matches(MENU_SOFT, value)) return "menu";
  if (value.split(" ").length <= 2) return "hold";
  return "menu";
}

export interface MenuOption {
  key: string;
  label: string;
}

const KEY_NAMES: Record<string, string> = {
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  star: "*",
  asterisk: "*",
  pound: "#",
  hash: "#",
};
const KEY = String.raw`(\d|zero|one|two|three|four|five|six|seven|eight|nine|star|asterisk|pound|hash|\*|#)`;
const PRESS_KEY = new RegExp(String.raw`\b(?:press|dial|push|select|enter|choose)\s+(?:the\s+)?${KEY}(?:\s+key)?(?![a-z0-9])`);
const PRESS_KEYS = new RegExp(PRESS_KEY.source, "g");
const LISTED_KEY = new RegExp(String.raw`^(?:or\s+|and\s+)?${KEY}\s+(?:for|to)\s+(.+)$`);

function keyFrom(word: string): string {
  return KEY_NAMES[word] ?? word;
}

/** "for the front desk" or "to make a reservation", without the lead word. */
function labelAfterLead(text: string): string | null {
  const match = text.match(/(?:^|\s)(?:for|to|if)\s+(.+)$/);
  return match ? match[1].trim() : null;
}

/**
 * One clause per key. With no punctuation, "for X press 1 for Y press 2" splits after each
 * key, and "press 1 for X press 2 for Y" splits before each.
 */
function menuClauses(text: string): string[] {
  const clauses: string[] = [];
  for (const raw of normalizePhoneTreeLine(text).split(/[.;!?,]+/)) {
    const clause = raw.trim();
    const presses = [...clause.matchAll(PRESS_KEYS)];
    if (presses.length < 2) {
      clauses.push(clause);
      continue;
    }
    const keyFirst = presses[0].index === 0;
    let from = 0;
    for (const press of presses) {
      const cut = keyFirst ? press.index! : press.index! + press[0].length;
      if (cut > from) clauses.push(clause.slice(from, cut).trim());
      from = cut;
    }
    clauses.push(clause.slice(from).trim());
  }
  return clauses;
}

/** An option with the clause its key is in. own is false when its label came from the clause before. */
interface ClauseOption extends MenuOption {
  clause: string;
  own: boolean;
}

function clauseOptions(text: string): ClauseOption[] {
  const options: ClauseOption[] = [];
  let pending: string | null = null;
  for (const clause of menuClauses(text)) {
    if (!clause) continue;
    const press = clause.match(PRESS_KEY);
    const listed = press ? null : clause.match(LISTED_KEY);
    let option: ClauseOption | null = null;
    if (press && press.index != null) {
      const after = clause.slice(press.index + press[0].length).trim();
      const before = clause.slice(0, press.index).trim();
      const own = (/^(?:for|to|if)\s/.test(after) ? labelAfterLead(after) : null) ?? labelAfterLead(before);
      const label = own ?? pending;
      if (label) option = { key: keyFrom(press[1]), label, clause, own: own != null };
    } else if (listed) {
      option = { key: keyFrom(listed[1]), label: listed[2].trim(), clause, own: true };
    }
    if (option) {
      if (!options.some((known) => known.key === option.key)) options.push(option);
      pending = null;
    } else if (!press) {
      pending = /^thank you\b/.test(clause) ? null : labelAfterLead(clause);
    }
  }
  return options;
}

/**
 * Keys an IVR line offers, with what each is for. Handles "press 1 for X", "for X, press 1",
 * and a list such as "press 1 for X, 2 for Y, or 0 for Z". Spoken digits count.
 */
export function menuOptions(text: string): MenuOption[] {
  return clauseOptions(text).map(({ key, label }) => ({ key, label }));
}

const MENU_STOP_WORDS = new Set([
  "a", "an", "the", "to", "for", "of", "and", "or", "if", "you", "your", "youre", "yours", "are", "is", "be",
  "been", "with", "about", "on", "in", "at", "it", "its", "this", "that", "these", "those", "please", "press",
  "dial", "our", "we", "us", "me", "my", "i", "im", "would", "like", "want", "wish", "need", "speak", "talk",
  "reach", "call", "get", "connect", "make", "now", "again", "here", "know", "number", "hear", "repeat", "menu",
  "option", "any", "other", "all", "more", "question", "information", "info", "can", "will", "may", "have", "has",
  "do", "doe", "ask", "tell", "find", "out", "what", "how", "when", "where", "which", "who", "why", "whether", "as",
  "so", "just", "also", "them", "they", "their", "there", "from", "by", "up", "one", "thank", "thanks", "welcome",
  "hello", "hi", "today", "currently", "existing", "new", "someone", "somebody", "anyone", "regarding",
]);

function stemWord(word: string): string {
  let out = word;
  if (out.length > 4 && out.endsWith("ies")) out = `${out.slice(0, -3)}y`;
  else if (out.length > 3 && out.endsWith("s") && !out.endsWith("ss")) out = out.slice(0, -1);
  if (out.length > 5 && out.endsWith("ing")) out = out.slice(0, -3);
  if (out.length > 4 && out.endsWith("e")) out = out.slice(0, -1);
  return out;
}

function menuWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/'s\b/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function isStopWord(word: string): boolean {
  return MENU_STOP_WORDS.has(word) || MENU_STOP_WORDS.has(stemWord(word));
}

function menuTokens(text: string): string[] {
  return menuWords(text)
    .filter((word) => !isStopWord(word))
    .map(stemWord);
}

/** Verbs whose object is where the call should go: "ask the front desk", "speak to a pharmacist". */
const DESTINATION_VERBS = new Set(["ask", "call", "reach", "contact", "speak", "talk", "connect", "transfer"]);
const DESTINATION_LEAD = new Set(["for", "to", "with", "me", "the", "a", "an", "someone", "somebody", "anyone", "at", "in", "from"]);

/** The noun phrase after "ask", "call", "speak to", and the like. "Ask about the rate" names none. */
function goalDestinations(goal: string): string[][] {
  const words = menuWords(goal);
  const found: string[][] = [];
  for (let i = 0; i < words.length; i += 1) {
    if (!DESTINATION_VERBS.has(words[i])) continue;
    let j = i + 1;
    while (j < words.length && DESTINATION_LEAD.has(words[j])) j += 1;
    const phrase: string[] = [];
    for (; j < words.length && !isStopWord(words[j]); j += 1) phrase.push(stemWord(words[j]));
    if (phrase.length > 0) found.push(phrase);
  }
  return found;
}

const LANGUAGE_WORDS: Record<string, string> = {
  english: "en",
  spanish: "es",
  espanol: "es",
  "español": "es",
  vietnamese: "vi",
  chinese: "zh",
  mandarin: "zh",
  cantonese: "zh",
  french: "fr",
  korean: "ko",
};

function optionLanguage(label: string): string | null {
  for (const word of label.toLowerCase().split(/[^a-zñ]+/)) {
    const code = LANGUAGE_WORDS[word];
    if (code) return code;
  }
  return null;
}

/** A lawyer, law firm, or attorney option. Personal calls never pick one, so no key is pressed for it here. */
const LEGAL_OPTION = /\b(?:lawyers?|law (?:firms?|offices?)|attorneys?|counsel|legal)\b/i;

/**
 * Options the session may press by itself: not a language, and not a legal role. In Vietnamese
 * mode, not a legal role in Vietnamese words either.
 */
function pressable(option: MenuOption, context: Pick<MenuContext, "vietnamese"> = {}): boolean {
  return (
    !optionLanguage(option.label) &&
    !LEGAL_OPTION.test(option.label) &&
    !(context.vietnamese && vietnameseLegalOption(option.label))
  );
}

/** In a menu of only language options, the call's language. A regional hint such as es-MX is es. */
function languageChoice(options: MenuOption[], language: string): MenuOption | null {
  if (options.length === 0 || !options.every((option) => optionLanguage(option.label))) return null;
  const wanted = language.toLowerCase().split("-")[0];
  return options.find((option) => optionLanguage(option.label) === wanted) ?? null;
}

function within(part: string[], whole: string[]): boolean {
  return part.length > 0 && part.every((token) => whole.includes(token));
}

/** The one option with the most words among `fits`. Null on a tie. */
function onlyBest(fits: { option: MenuOption; tokens: string[] }[]): MenuOption | null {
  if (fits.length === 0) return null;
  const most = Math.max(...fits.map((fit) => fit.tokens.length));
  const top = fits.filter((fit) => fit.tokens.length === most);
  return top.length === 1 ? top[0].option : null;
}

export interface MenuContext {
  goal: string;
  /** Who the assistant should ask for. Often the destination itself, such as "the front desk". */
  recipient?: string | null;
  language?: string;
  /** VIETNAMESE_MODE_ENABLED and a Vietnamese call: "Tiếng Việt, bấm số 3" is a language option too. */
  vietnamese?: boolean;
  /**
   * PHONE_TREE_HOLD_FIX_ENABLED: accents and honorifics do not count, and once the menu has finished, an option
   * for a person can be picked by first name or surname alone (calls 27b268cb and 6676cc75).
   */
  names?: boolean;
}

/** "Raúl" is "Raul", and "Nguyễn Đức" is "Nguyen Duc". */
export function foldAccents(text: string): string {
  return text.normalize("NFD").replace(/\p{M}+/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D");
}

/** Said before a name: "Mr. Raul", "Señor Conde", "anh Tuấn", "chị Lan". Folded, lowercase. */
const HONORIFICS = new Set([
  "mr", "mrs", "ms", "miss", "mx", "dr", "doctor", "sr", "sra", "srta", "senor", "senora", "senorita", "anh", "chi",
]);

/** An honorific is dropped only before another word, so a name that is one ("Anh") is kept. */
function withoutHonorifics(words: string[]): string[] {
  return words.filter((word, index) => !(HONORIFICS.has(word) && index + 1 < words.length));
}

/** menuTokens, with accents and honorifics left out. */
function foldedTokens(text: string): string[] {
  return withoutHonorifics(menuWords(foldAccents(text)))
    .filter((word) => !isStopWord(word))
    .map(stemWord);
}

/** Where in an office, not who: "the front desk", "Raul Conde's office". */
const PLACE_WORDS = new Set(
  ["office", "department", "dept", "desk", "front", "line", "team", "center", "centre", "group", "staff", "main", "general", "extension", "ext"].map(
    stemWord,
  ),
);

function nameTokens(text: string): string[] {
  return foldedTokens(text).filter((token) => !PLACE_WORDS.has(token));
}

/** Words written with a capital, as tokens: the names in "To reach Raul Conde, press three." */
function capitalizedTokens(text: string): Set<string> {
  const words = foldAccents(text).replace(/['’]s\b/g, "").match(/[A-Za-z0-9]+/g) ?? [];
  const found = new Set<string>();
  words.forEach((word, index) => {
    const lower = word.toLowerCase();
    if (!/^[A-Z]/.test(word) || isStopWord(lower) || (HONORIFICS.has(lower) && index + 1 < words.length)) return;
    const token = stemWord(lower);
    if (!PLACE_WORDS.has(token)) found.add(token);
  });
  return found;
}

/**
 * Who the goal and the recipient name: every word of the recipient, the phrase after "ask for", "reach", or
 * "speak to" in the goal, and the goal's capitalized words, such as "Raul" in "Mr. Raul".
 */
function namedPeople(context: MenuContext): Set<string> {
  const goal = foldAccents(context.goal);
  const destinations = goalDestinations(goal).flatMap((phrase) => withoutHonorifics(phrase));
  return new Set([
    ...nameTokens(context.recipient ?? ""),
    ...[...capitalizedTokens(goal)],
    ...destinations.filter((token) => !PLACE_WORDS.has(token) && !HONORIFICS.has(token)),
  ]);
}

/**
 * The one option for a person the goal or recipient names by first name or surname: "Mr. Raul" and "To reach Raul
 * Conde". Its other words must be capitalized, as a name is, so "Holiday Inn rewards" is not "Holiday Inn". Two
 * options that fit, such as Raul Conde and Raul Martinez, return null, so the model decides.
 */
function nameChoice(lines: string[], options: MenuOption[], context: MenuContext): MenuOption | null {
  const people = namedPeople(context);
  if (people.size === 0) return null;
  const capitalized = capitalizedTokens(lines.join(" "));
  const fits = options.filter((option) => {
    if (!pressable(option, context)) return false;
    const tokens = nameTokens(option.label);
    return tokens.some((token) => people.has(token)) && tokens.every((token) => people.has(token) || capitalized.has(token));
  });
  return fits.length === 1 ? fits[0] : null;
}

/**
 * A key to press as soon as this line is heard: its option names where the call is going,
 * that is the recipient, or the phrase after "ask", "call", "speak to" in the goal. A topic
 * of the goal ("billing" in "ask the front desk about billing") is not a destination, and a
 * synonym never counts. In a menu of only languages, the call's language.
 */
export function exactMenuChoice(text: string, context: MenuContext): MenuOption | null {
  const options = menuOptions(text);
  const language =
    languageChoice(options, context.language ?? "en") ?? (context.vietnamese ? vietnameseMenuChoice([text], options) : null);
  if (language) return language;
  const tokenize = context.names ? foldedTokens : menuTokens;
  const destinations = context.names
    ? goalDestinations(foldAccents(context.goal)).map(withoutHonorifics)
    : goalDestinations(context.goal);
  const recipient = tokenize(context.recipient ?? "");
  const fits = options
    .filter((option) => pressable(option, context))
    .map((option) => ({ option, tokens: tokenize(option.label) }))
    .filter(
      ({ tokens }) =>
        within(tokens, recipient) ||
        destinations.some((destination) => within(tokens, destination) || (destination.length >= 2 && within(destination, tokens))),
    );
  return onlyBest(fits);
}

/**
 * Once the menu has finished: across every option heard, the one whose words all appear in
 * the goal or the recipient. Null when none does, or two do equally, so the model decides.
 * With names on, an option for a person the goal names by first name or surname fits too.
 */
export function settledMenuChoice(lines: string[], context: MenuContext): MenuOption | null {
  const options: MenuOption[] = [];
  for (const line of lines) {
    for (const option of menuOptions(line)) {
      if (!options.some((known) => known.key === option.key)) options.push(option);
    }
  }
  const language =
    languageChoice(options, context.language ?? "en") ?? (context.vietnamese ? vietnameseMenuChoice(lines, options) : null);
  if (language) return language;
  const tokenize = context.names ? foldedTokens : menuTokens;
  const known = [...tokenize(context.goal), ...tokenize(context.recipient ?? "")];
  const fits = options
    .filter((option) => pressable(option, context))
    .map((option) => ({ option, tokens: tokenize(option.label) }))
    .filter(({ tokens }) => within(tokens, known));
  // Two full matches that tie are for the model, as before.
  if (!context.names || fits.length > 0) return onlyBest(fits);
  return nameChoice(lines, options, context);
}

const INVALID_ENTRY = [
  /\bnot (?:a )?valid\b/,
  /\binvalid (?:entry|option|selection|response|choice|input)\b/,
  /\b(?:i|we) did(?:n't| not) (?:get|receive|understand|catch|hear|recognize)\b/,
  /\bsorry,? (?:i )?did(?:n't| not) (?:get|catch|understand|hear)\b/,
  /\bplease try again\b/,
  /\bno (?:valid )?(?:response|input|selection|entry) (?:was )?received\b/,
];

/** "I'm sorry, I did not receive a valid response." The menu will play again. */
export function isInvalidEntryLine(text: string): boolean {
  return matches(INVALID_ENTRY, normalizePhoneTreeLine(text));
}

/**
 * What a notice says about the last answer. invalid: "that is not a valid entry", so a key or a word is
 * turned down. not_understood: "I didn't understand", so a spoken answer is, but a key may not have
 * registered. no_input: "I didn't hear anything", so nothing is turned down.
 */
export type MenuNotice = "invalid" | "not_understood" | "no_input";

const NOTICE_INVALID = /\bnot (?:a )?valid\b|\binvalid (?:entry|option|selection|response|choice|input|number)\b|\bnot recogni[sz]ed\b/;
const NOTICE_NO_INPUT =
  /\b(?:i|we) did(?:n't| not) hear\b|\b(?:i|we) did(?:n't| not) (?:receive|get) (?:anything|(?:a |an |any )?(?:valid )?(?:response|input|entry|selection))\b|\bno (?:valid )?(?:response|input|selection|entry) (?:was )?received\b/;
const NOTICE_RANK: Record<MenuNotice, number> = { no_input: 0, not_understood: 1, invalid: 2 };

/**
 * The notice sentences in a line, by the strongest kind among them, and the rest of the line, such as the
 * menu asking again: "I'm sorry, I didn't understand. Which best describes your business?" Null with none.
 * A sentence that offers a key is an option, never a notice.
 */
export function menuNotice(text: string): { kind: MenuNotice; rest: string } | null {
  let kind: MenuNotice | null = null;
  const rest: string[] = [];
  for (const sentence of text.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/).filter(Boolean)) {
    const value = normalizePhoneTreeLine(sentence);
    const found: MenuNotice | null = PRESS_KEY.test(value)
      ? null
      : NOTICE_INVALID.test(value)
      ? "invalid"
      : NOTICE_NO_INPUT.test(value)
        ? "no_input"
        : matches(INVALID_ENTRY, value)
          ? "not_understood"
          : null;
    if (!found) rest.push(sentence);
    else if (kind == null || NOTICE_RANK[found] > NOTICE_RANK[kind]) kind = found;
  }
  return kind ? { kind, rest: rest.join(" ") } : null;
}

/**
 * What a menu asks to be said, when it lists choices: "Say law firm, body shop, or medical provider" offers
 * three answers. "Say your date of birth" names one thing to say, not a choice, so it offers none.
 */
function spokenOptions(text: string): string[] {
  const options: string[] = [];
  for (const match of normalizePhoneTreeLine(text).matchAll(/\b(?:say|choose)\s+([^.?!]+)/g)) {
    const choices = match[1]
      .split(/,|\bor\b|\band\b/)
      .map((part) =>
        menuWords(part)
          .filter((word, index) => index > 0 || !["a", "an", "the"].includes(word))
          .join(" "),
      )
      .filter(Boolean);
    if (choices.length >= 2) options.push(...choices);
  }
  return options;
}

/**
 * Whether these menu lines ask to be told this: "Claimant" is not one of "law firm, body shop, or medical
 * provider". Null when they ask for nothing in particular, such as a date or a number.
 */
export function menuAsksFor(lines: string[], said: string): boolean | null {
  const options = lines.flatMap(spokenOptions);
  if (options.length === 0) return null;
  const words = menuWords(said).join(" ");
  return options.some((option) => words.includes(option) || option.includes(words));
}

/** The same menu prompt, however the transcript spelled its digits. */
export function menuRepeatKey(text: string): string {
  return normalizePhoneTreeLine(text)
    .replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine)\b/g, (word) => KEY_NAMES[word])
    .replace(/[^a-z0-9*# ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Sentences that have ended: closed by . ! or ?, and the last one too once the transcript is final. */
function finishedSentences(text: string, final: boolean): string[] {
  const parts = text.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/).filter(Boolean);
  return parts.filter((part, index) => /[.!?]["')\]]*$/.test(part) || (final && index === parts.length - 1));
}

/** Who a key reaches when it reaches a live person, in the far end's words. */
const LIVE_PERSON =
  /\b(?:operator|receptionist|attendant|immediate assistance|next available (?:agent|representative|rep|associate|person|team member)|(?:live|real) (?:person|agent|representative|rep|human)|(?:speak|talk) (?:to|with) (?:a |an )?(?:person|representative|rep|agent|associate|someone|somebody))\b/;

/** A key that reaches something else, even with an agent in its words: a callback, a voicemail, the website, more holding. */
const NOT_LIVE =
  /\b(?:call(?:s|ing)? you back|callback|call back|voice ?mail|voice message|(?:leave|record) (?:a |an |your )?(?:message|voicemail)|please hold|website|web site|online)\b/;

/** Keys that only move about the menu or the recording. */
const MENU_MECHANICS = /\b(?:more options|other options|repeat|again|(?:main|previous|last) menu|return to|go back|start over|finished|hang up)\b/;

function liveLabel(scope: string): string {
  const value = normalizePhoneTreeLine(scope);
  const next = value.match(/\bnext available (agent|representative|rep|associate|person|team member)\b/);
  if (next) return `the next available ${next[1]}`;
  if (/\boperator\b/.test(value)) return "the operator";
  if (/\breceptionist\b/.test(value)) return "the receptionist";
  if (/\battendant\b/.test(value)) return "an attendant";
  if (/\bimmediate assistance\b/.test(value)) return "immediate assistance";
  const live = value.match(/\b(?:live|real) (person|agent|representative|rep|human)\b/);
  return live ? `a live ${live[1]}` : "a person";
}

/** What a key reaches, from its own clause and label. A label from the clause before counts only for a key with none of its own. */
function optionScope(option: ClauseOption): string {
  return normalizePhoneTreeLine(`${option.clause} ${option.label}`);
}

export interface LiveKeyOffer {
  key: string;
  label: string;
  sentence: string;
}

/**
 * Keys that finished sentences offer for a live person: "If you need immediate assistance, please dial
 * zero and the next available agent will assist you", "press 0 for the operator". Each key is read from
 * its own clause, so "Please hold for the next available agent, or press 1 to request a callback" offers
 * no one, and a key for a callback, a voicemail, or the website is not a person.
 */
export function liveKeyOffers(text: string, final: boolean): LiveKeyOffer[] {
  const offers: LiveKeyOffer[] = [];
  for (const sentence of finishedSentences(text, final)) {
    for (const option of clauseOptions(sentence)) {
      const scope = optionScope(option);
      if (LIVE_PERSON.test(scope) && !NOT_LIVE.test(scope)) offers.push({ key: option.key, label: liveLabel(scope), sentence });
    }
  }
  return offers;
}

/** The first key offered for a live person, or null. */
export function liveKeyOffer(text: string, final: boolean): LiveKeyOffer | null {
  return liveKeyOffers(text, final)[0] ?? null;
}

/**
 * Another key in these lines goes somewhere the goal might name, such as claims or billing. Keys for a
 * person, a callback, a voicemail, a language, a lawyer, or moving about the menu do not count.
 */
export function offersOtherPlace(lines: string[], key: string): boolean {
  return lines.some((line) =>
    clauseOptions(line).some((option) => {
      if (option.key === key || !pressable(option)) return false;
      const scope = optionScope(option);
      return !LIVE_PERSON.test(scope) && !NOT_LIVE.test(scope) && !MENU_MECHANICS.test(scope);
    }),
  );
}

/**
 * "Do not", "don't", or "never" a few words before an ask turns it down, and so does "can't" or "unable to"
 * just before it: "If you can't reach anyone, leave a voicemail" does not ask for anyone.
 */
const TURNED_DOWN =
  /(?:\b(?:do not|don't|dont|never|no need to|without)\s+(?:[a-z']+\s+){0,3}|\b(?:can't|cant|cannot|can not|unable to|couldn't|couldnt|could not)\s+)$/;

function asked(text: string, pattern: RegExp, accept: (match: RegExpMatchArray) => boolean = () => true): boolean {
  for (const match of text.matchAll(pattern)) {
    if (TURNED_DOWN.test(text.slice(Math.max(0, (match.index ?? 0) - 40), match.index))) continue;
    if (accept(match)) return true;
  }
  return false;
}

const PERSON_WORDS = "person|human|operator|representative|rep|agent|attendant|receptionist|associate";
const ASK_KEY = new RegExp(String.raw`\b(?:press|dial|hit|push|enter|select)(?:ing)?\s+(?:the\s+)?${KEY}(?![a-z0-9])`, "g");
/** "Get" asks for a person only with one named: "get a representative", not "get someone to call the owner back". */
const ASK_PERSON = new RegExp(
  String.raw`\b(?:(?:reach|speak (?:to|with)|talk (?:to|with)|connect (?:to|with)|be (?:transferred|connected) to|ask for|get through to|transfer to)\s+(?:a |an |the )?(?:live |real |actual )?(?:${PERSON_WORDS}|someone|somebody|anyone)|get (?:a|an|the) (?:live |real |actual )?(?:${PERSON_WORDS}))\b`,
  "g",
);
const NAMES_PERSON = new RegExp(String.raw`\b(?:${PERSON_WORDS}|someone|somebody|anyone|immediate assistance)\b`);

function askText(goal: string, notes: string): string {
  return normalizePhoneTreeLine(`${goal} ${notes}`).replace(/’/g, "'");
}

/** The goal or the notes say to press this key. "Do not press 0" does not. */
export function asksToPressKey(goal: string, notes: string, key: string): boolean {
  return asked(askText(goal, notes), ASK_KEY, (match) => keyFrom(match[1]) === key);
}

/** The goal or the notes ask for a live person, or to press this key. "Do not press 0" does not. */
export function asksForLiveKey(goal: string, notes: string, key: string): boolean {
  return asksToPressKey(goal, notes, key) || asked(askText(goal, notes), ASK_PERSON);
}

/** The goal or the notes ask for a live person, or to press a key for one. */
export function asksForLivePerson(goal: string, notes: string): boolean {
  const text = askText(goal, notes);
  if (asked(text, ASK_PERSON)) return true;
  return text.split(/(?<=[.!?;])\s+/).some((sentence) => NAMES_PERSON.test(sentence) && asked(sentence, ASK_KEY));
}

/** "Leave a message", "leave her a voicemail", "leave Vanessa a detailed message". */
const ASK_MESSAGE = /\bleave (?:[a-z']+\s+){0,3}?(?:voice ?mail|voice message|message)\b/g;

/** The goal or the notes ask for a voicemail message. "Do not leave a message" does not. */
export function asksToLeaveMessage(goal: string, notes: string): boolean {
  return asked(askText(goal, notes), ASK_MESSAGE);
}

/** Recorded queue copy, or a plain ask to hold. "Please wait for the tone" is not this. */
function isQueueCopy(value: string): boolean {
  return matches(QUEUE_RECORDING, value) || /\b(?:stay|remain) on the line\b|\bplease (?:continue to )?hold\b|\bcontinue holding\b/.test(value);
}

/**
 * Queue copy anywhere in the line: all agents are busy, please stay on the line, the next available agent.
 * A key offered for a person is not queue copy: "the next available agent will assist you".
 */
export function isQueueCopyLine(text: string): boolean {
  return finishedSentences(text, true).some((sentence) => isQueueCopy(normalizePhoneTreeLine(sentence)) && liveKeyOffers(sentence, true).length === 0);
}

const RECORD_CUE = /\b(?:record your message|(?:at|after) the (?:tone|beep)|(?:begin|start) (?:speaking|recording) (?:at|after))\b/;
const RECORD_OPTION = /\bto (?:leave|record) (?:a |your )?(?:message|voicemail)\b/;
/** A menu asking for keys or an answer after its tone: "At the tone, please enter your policy number", "say the department". */
const TONE_PROMPT = /\b(?:press(?:ing)?|enter(?:ing)?|dial(?:ing)?|key in|type|say|state|spell|tell (?:me|us))\b/;
const MESSAGE_WORD = /\b(?:message|voice ?mail|recording)\b/;

export interface RecordCue {
  cue: string;
  sentence: string;
}

/**
 * A finished sentence that says the recording starts at the tone: "Record your message at the tone." In a
 * line with queue copy it is the queue offering to take a message, so a call on hold stays on hold. An
 * option to leave one ("by pressing 1", "to leave a message, press 3") and a menu asking for keys or an
 * answer after its tone ("please enter your PIN after the beep") are not the recording starting either.
 */
export function voicemailCue(text: string, final: boolean): RecordCue | null {
  if (isQueueCopyLine(text)) return null;
  for (const sentence of finishedSentences(text, final)) {
    const value = normalizePhoneTreeLine(sentence);
    const cue = value.match(RECORD_CUE);
    if (!cue) continue;
    if ((PRESS_KEY.test(value) && RECORD_OPTION.test(value)) || /\bby (?:pressing|dialing|selecting|choosing)\b/.test(value)) continue;
    if (TONE_PROMPT.test(value) && !MESSAGE_WORD.test(value)) continue;
    return { cue: cue[0], sentence };
  }
  return null;
}

/** The words of a voicemail's record cue, or null. */
export function voicemailRecordCue(text: string, final: boolean): string | null {
  return voicemailCue(text, final)?.cue ?? null;
}

/** A voicemail in its owner's words: out of the office, not available to take your call, you've reached her voicemail. */
const VOICEMAIL_MARKER =
  /\b(?:out of (?:the )?office|(?:not available|unavailable) to (?:take|answer) (?:your|the|my) (?:call|phone)|away from (?:my|the|his|her) (?:desk|phone)|you(?:'|’)?ve reached (?:[a-z]+(?:'|’)s |the )?(?:voice ?mail|mailbox)|you have reached (?:[a-z]+(?:'|’)s |the )?(?:voice ?mail|mailbox)|voice ?mail ?box|mailbox (?:is full|of|for)|(?:i(?:'|’)?m|i am) (?:currently )?(?:away|out|unavailable|not available))\b/;

/**
 * A greeting that is plainly a voicemail, in its owner's words: "I am currently out of office", "you've
 * reached Daniel's voicemail". "Leave us a voicemail" is not, nor is a sentence with a key in it, nor a
 * line with queue copy, so a call on hold stays on hold.
 */
export function soundsLikeVoicemail(text: string): boolean {
  if (isQueueCopyLine(text)) return false;
  return finishedSentences(text, true).some((sentence) => {
    const value = normalizePhoneTreeLine(sentence);
    if (!VOICEMAIL_MARKER.test(value) || /\b(?:press|pressing|dial|dialing)\b/.test(value)) return false;
    return !matches(HOLD, value);
  });
}

/** "To hear this message again" and "to hear this message in Spanish" are an ordinary menu's, not the menu after recording. */
const POST_RECORD =
  /\b(?:to (?:send|save|deliver|keep|review|play|hear|listen to|re-?record|erase|delete|cancel|discard) (?:this |your |the )?(?:message|recording|it)(?![a-z'])(?! again\b)(?! in [a-z])|if you are (?:satisfied|happy|finished) with (?:this |your |the )?message\b)/;

/** The menu a voicemail plays once it has recorded: "To send this message, press pound or hang up." */
export function isPostRecordMenu(text: string): boolean {
  return POST_RECORD.test(normalizePhoneTreeLine(text));
}

const OWNER =
  /\b[Yy]ou(?:(?:'|’)?ve| have) reached (?:the (?:voice ?mail(?:box)?|mailbox) (?:of|for) )?(?:(?:Dr|Mr|Mrs|Ms|Miss|Mx)\.? )?([A-Z][a-z]+(?:['’-](?![sS]\b)[A-Za-z]+)?)\b/;
const OWNER_NOT_A_NAME = new Set(["the", "our", "a", "an", "this", "voicemail", "mailbox"]);

/** The person a voicemail greeting names: "Hi, you've reached Vanessa in the Progressive claims department." */
export function voicemailOwner(text: string): string | null {
  const match = text.match(OWNER);
  const name = match?.[1] ?? null;
  return name && !OWNER_NOT_A_NAME.has(name.toLowerCase()) ? name : null;
}

/**
 * MENU_TO_PERSON_FIX_ENABLED: what says a person is speaking. Their name ("this is Kendall", "my name is Kendall",
 * "you're speaking with Kendall", "Kendall speaking"), or a question for the caller ("how can I help you", "can I
 * help you", "who am I speaking with"). "Front desk" and "thank you for holding" can start their line, but alone they
 * are not one.
 */
export type PersonCue = "name" | "speaking" | "question";

export interface PersonAfterMenu {
  /** Where the person's words start, in characters of the transcript with its spaces collapsed. 0: all of it is theirs. */
  at: number;
  /** The transcript's length, spaces collapsed. */
  length: number;
  /** The menu or hold words before the person. Empty when those came in the transcript before. */
  menu: string;
  /** The person's first line: the transcript from the split on. */
  person: string;
  cue: PersonCue;
}

/** After "this is": places, the business, and plain words, which are not a person's name. */
const NOT_A_PERSON = new Set([
  ...NOT_A_NAME,
  ...["a", "an", "it", "its", "not", "to", "for", "about", "regarding", "in", "on", "at", "my", "his", "her", "their"],
  ...["just", "only", "still", "also", "now", "being", "going", "where", "what", "how", "who", "why", "when", "that"],
  ...["this", "very", "so", "please", "important", "urgent", "hotel", "front", "desk", "reception", "concierge", "valet"],
  ...["housekeeping", "reservations", "reservation", "sales", "accounting", "management", "security", "maintenance"],
  ...["room", "guest", "office", "line", "call", "message", "recording", "voicemail", "mailbox", "operator"],
  ...["receptionist", "attendant", "assistant", "virtual", "digital", "main", "general", "lobby", "booking", "bookings"],
  ...["us", "me", "you", "him", "them", "someone", "somebody", "anyone"],
]);

/** Before "speaking": "Spanish speaking", "am I speaking", "you are speaking with". A place ("front desk speaking") is a person. */
const NOT_A_SPEAKER = new Set(
  ["spanish", "english", "french", "vietnamese", "chinese", "mandarin", "cantonese", "korean", "i", "you", "we", "they"].concat(
    ["he", "she", "am", "are", "is", "was", "were", "be", "been", "currently", "now", "not", "for", "to", "while", "when"],
  ),
);

const SELF_NAMED = /\b(?:this is|my name is|speaking with) ([a-z][a-z.'’-]{1,20})/gi;
const SPEAKER = /\b([a-z][a-z.'’-]{1,20}) speaking\b/gi;
const CALLER_ASKS = [
  /\bhow (?:can|may|could) (?:i|we) (?:help|assist|direct)\b/i,
  /\b(?:can|may|could) i help you\b/i,
  /\bwho am i speaking (?:with|to)\b/i,
  /\bwhat can (?:i|we) (?:do|help)\b/i,
];

/** A recording that names itself as one: "this is the automated attendant", "I'm your virtual assistant". */
const ATTENDANT = /\b(?:automated|virtual|digital assistant|ai (?:assistant|agent))\b/;

/**
 * MENU_TO_PERSON_FIX_ENABLED (Hotel Grand): a recording saying a transfer is under way, "You are being transferred to
 * the operator.", which main reads as neither hold nor queue copy. A person's "let me transfer you" is not this.
 */
const TRANSFER_RECORDING = [
  /\b(?:you are|you're|your call is) (?:now )?being (?:transferred|connected)\b/,
  /\b(?:you will|you'll) (?:now )?be (?:transferred|connected)\b/,
  /\bplease (?:hold|wait) while (?:we|i) (?:transfer|connect)\b/,
  /\btransferring your call\b/,
];

/** MENU_TO_PERSON_FIX_ENABLED: a transfer recording, which holds a live call until the person it reaches speaks. */
export function isTransferRecording(text: string): boolean {
  return matches(TRANSFER_RECORDING, normalizePhoneTreeLine(text));
}

/** A recording's words, which a person picking up does not say. Thanks for calling, holding, or waiting are said by people. */
const RECORDED_WORDS = [
  ...TRANSFER_RECORDING,
  /\bpress\b/,
  /\bdial\b/,
  /\bkeypad\b/,
  /\benter your\b/,
  /\bplease (?:say|enter)\b/,
  /\byou can (?:say|press)\b/,
  /\bsay something like\b/,
  /\bin a few words\b/,
  /\bfor english\b/,
  /\bpara espa[nñ]ol\b/,
  SPANISH_KEY,
  /\bplease (?:continue to )?hold\b/,
  /\bcontinue holding\b/,
  /\bhold music\b/,
  /\b(?:stay|remain) on the line\b/,
  /\bplease wait\b/,
  /\btransfer (?:you|your call)\b/,
  ...QUEUE_RECORDING,
  /\bplease listen\b/,
  /\bmenu options\b/,
  /\bthis call (?:may|will) be (?:monitored|recorded)\b/,
  /\bto better (?:serve|assist)\b/,
  ATTENDANT,
  ...AD_WORDING,
  CLOSED_OFFICE,
];

/** A voicemail greeting's words. The owner's standing rule: a voicemail greeting is never a person. */
const MAILBOX_WORDS = [
  /\bleave (?:me |us |him |her |them )?(?:a |your )?(?:brief |short |quick |detailed )?(?:message|voice ?mail)\b/,
  /\b(?:at|after) the (?:tone|beep)\b/,
  /\brecord your message\b/,
  /\bvoice ?mail\b/,
  /\bmail ?box\b/,
  /\byou(?:'|’)?ve reached\b/,
  /\byou have reached\b/,
  /\b(?:can(?:'|’)?t|cannot|can not|unable to) (?:take|answer|get to|come to) (?:your|the|my|this) (?:call|phone)\b/,
  /\bmissed (?:you|your call)\b/,
  /\b(?:get|call) (?:right )?back to you\b/,
  /\breturn your call\b/,
  VOICEMAIL_MARKER,
];

/** A key in the sentence: an option such as "to leave a message, press 3", not a mailbox greeting. */
const OFFERS_KEY = /\b(?:press|pressing|dial|dialing)\b/;
/** Thanks a person says too. They neither make a line a hold nor make it recorded. */
const COURTESY = /\b(?:thank you|thanks) for (?:holding|waiting|your patience|calling)\b/g;
/** What can start a person's line before their name or question: a hello, thanks, or the desk they answer for. */
const LEAD_IN =
  /(?:\b(?:hi|hello|hey|yes|yeah|good (?:morning|afternoon|evening)|(?:thank you|thanks) for (?:holding|waiting|calling)|front desk)[\s,.!]*)+$/i;

/**
 * MENU_TO_PERSON_FIX_ENABLED: a menu or a hold: a key or an answer asked for, hold wording, or queue copy. Thanks for
 * holding alone is a person's line as often as a queue's, so it is not.
 */
export function soundsLikeMenuOrHold(text: string): boolean {
  const value = normalizePhoneTreeLine(text);
  const bare = value.replace(COURTESY, " ");
  return (
    isMenuActionLine(value) || SPANISH_KEY.test(value) || matches(HOLD, bare) || matches(QUEUE_RECORDING, value) || matches(TRANSFER_RECORDING, bare)
  );
}

/**
 * A virtual or automated attendant named after the menu's last ask or hold: the question after it is the recording's,
 * as in "Please hold. This is the automated attendant, how can I help you?"
 */
function attendantLast(menu: string): boolean {
  const value = normalizePhoneTreeLine(menu);
  let end = 0;
  for (const pattern of [...MENU_ACTION, SPANISH_KEY, ...HOLD, ...QUEUE_RECORDING]) {
    for (const match of value.matchAll(new RegExp(pattern.source, "g"))) end = Math.max(end, match.index + match[0].length);
  }
  return ATTENDANT.test(value.slice(end));
}

/** A voicemail greeting or a closed office, in any sentence that offers no key. */
function soundsLikeMailbox(flat: string): boolean {
  return finishedSentences(flat, true).some((sentence) => {
    const value = normalizePhoneTreeLine(sentence);
    if (CLOSED_OFFICE.test(value) && !isMenuActionLine(value)) return true;
    return !OFFERS_KEY.test(value) && matches(MAILBOX_WORDS, value);
  });
}

/** A name, with capitals when the line has any, that is not a place or a plain word, and is not someone's ("Kendall's line"). */
function personName(word: string, cased: boolean, notNames: ReadonlySet<string>): boolean {
  const name = word.replace(/[.'’-]+$/, "");
  if (name.length < 2 || /['’]s$/i.test(name) || notNames.has(name.toLowerCase())) return false;
  return !cased || /^[A-Z]/.test(name);
}

/** The cue in a person's line, or null when the line is not clearly theirs. */
function personCue(person: string): PersonCue | null {
  const value = normalizePhoneTreeLine(person);
  if (!value || matches(RECORDED_WORDS, value) || matches(MAILBOX_WORDS, value) || isOneWayAnnouncement(person)) return null;
  const cased = /[A-Z]/.test(person);
  if ([...person.matchAll(SELF_NAMED)].some((match) => personName(match[1], cased, NOT_A_PERSON))) return "name";
  if ([...person.matchAll(SPEAKER)].some((match) => personName(match[1], false, NOT_A_SPEAKER))) return "speaking";
  return CALLER_ASKS.some((pattern) => pattern.test(person)) ? "question" : null;
}

/** Where a person's line could start: after each sentence or clause, and before each cue with its lead-in. */
function splitPoints(flat: string, fromStart: boolean): number[] {
  const points = new Set<number>(fromStart ? [0] : []);
  for (const match of flat.matchAll(/[.!?,;:]["')\]]*\s+/g)) points.add(match.index + match[0].length);
  for (const pattern of [SELF_NAMED, SPEAKER, ...CALLER_ASKS.map((ask) => new RegExp(ask.source, "gi"))]) {
    for (const match of flat.matchAll(pattern)) {
      const head = flat.slice(0, match.index);
      points.add(match.index - (head.match(LEAD_IN)?.[0].length ?? 0));
    }
  }
  return [...points].filter((at) => at < flat.length).sort((a, b) => a - b);
}

/**
 * MENU_TO_PERSON_FIX_ENABLED (call e8dc526e): the menu or hold ran straight into a person in one transcript ("...press 5.
 * Please hold. Hi, this is Kendall at the front desk."), or, with afterMenu, the transcript before was a menu or hold.
 * The split is the earliest point where everything before it is a menu or hold, and everything after it is the
 * person's: their name or a question for the caller, with no recording's words and no voicemail's. Null otherwise:
 * recorded thanks and queue copy ("thank you for calling Hotel ZaZa, your call is important"), a menu option ("for the
 * front desk, press 0"), and a voicemail greeting, anywhere in the transcript, are never a person.
 */
export function personAfterMenu(text: string, afterMenu = false): PersonAfterMenu | null {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat || isNonSpeechTranscript(flat) || soundsLikeMailbox(flat)) return null;
  // Call b3d73233: a recording whose speaker is the one calling, and which names that speaker again further on ("...
  // I can transfer you to a live agent. Again, this is Mike with the caller."), is one recording, with no person
  // after a hold in it. A queue's or a menu's own callback number is not that: the person after it is found as before.
  if (speakerIsCalling(flat)) return null;
  for (const at of splitPoints(flat, afterMenu)) {
    const menu = flat.slice(0, at).trim();
    // All of it is theirs only after a menu or hold heard before. Otherwise one has to come first, with no attendant after it.
    if (at === 0 ? !afterMenu : !soundsLikeMenuOrHold(menu) || attendantLast(menu)) continue;
    const person = flat.slice(at).trim();
    const cue = personCue(person);
    if (cue) return { at, length: flat.length, menu, person, cue };
  }
  return null;
}

/**
 * MENU_TO_PERSON_FIX_ENABLED (call 50644666): a person asking for a moment: "let me check", "let me go ask the host",
 * "one moment", "hold on", "give me a sec". Bob waits for them, and is never muted.
 */
const MOMENT =
  /\b(?:let me (?:go )?(?:check|see|look|ask|find out|grab|get|pull (?:it|that) up|double[- ]check)|one (?:moment|sec(?:ond)?|minute)|hold on|give me (?:a|one|just a) (?:sec(?:ond)?|moment|minute)|just a (?:sec(?:ond)?|moment|minute)|be right back|i(?:'ll| will) (?:go )?(?:check|ask|see|find out|be right back)|bear with me)\b/;

export function asksForAMoment(text: string): boolean {
  return MOMENT.test(normalizePhoneTreeLine(text));
}

/** A hesitation at the start of a clause: "Uh, the wait time?" A recording never has one. */
const HESITATION = /(?:^|[.!?,;]\s*)(?:uh+|um+|uhm|erm?|oh|hmm+|ah)\b/;

/** Queue copy only a recording says. A person's "the wait time?" or "our next available is eight thirty" is not this. */
const RECORDED_QUEUE = [
  /\banswered in the order\b/,
  /\b(?:estimated|approximate|expected) (?:wait|hold) time\b/,
  /\ball of our (?:representatives|agents|associates|specialists|team members)\b/,
  /\ball (?:of )?(?:our )?(?:agents|representatives|associates|specialists) (?:are )?(?:currently )?(?:busy|assisting|helping)\b/,
  /\byour call is (?:very )?important\b/,
  /\bnext available (?:representative|agent|associate|specialist|team member)\b/,
  /\bhighest (?:call )?volume\b/,
];

/**
 * MENU_TO_PERSON_FIX_ENABLED: once a person has answered, only queue copy a recording says puts the call back on hold,
 * with no hesitation, no question, and no asking for a moment, which are a person's.
 */
export function recordedQueue(text: string): boolean {
  const value = normalizePhoneTreeLine(text);
  return matches(RECORDED_QUEUE, value) && !HESITATION.test(value) && !value.includes("?") && !MOMENT.test(value);
}

/**
 * MENU_TO_PERSON_FIX_ENABLED: on hold after a person answered, words that are theirs again: speech with no hold, queue,
 * menu, recording, or voicemail words. "Thank you for holding" alone is a queue's as often as a person's.
 */
export function personSpeechOnHold(text: string): boolean {
  const value = normalizePhoneTreeLine(text);
  if (!value || isNonSpeechTranscript(value)) return false;
  // Call b3d73233: a recording whose speaker is the one calling is no one coming back. A number to call or a goodbye is
  // what the person who answered says when they do, so those end the hold as before.
  if (matches(MAILBOX_WORDS, value) || isMenuActionLine(value) || SPANISH_KEY.test(value) || speakerIsCalling(text)) return false;
  const words = value.replace(COURTESY, " ");
  if (matches(HOLD, words) || matches(RECORDING, words) || matches(RECORDED_WORDS, words)) return false;
  return /[\p{L}\p{N}]{2,}/u.test(words);
}

/**
 * MENU_TO_PERSON_FIX_ENABLED (call 50644666): a greeting a recording plays, even with a person's words in it ("how can I
 * help you?"): it also says what a person picking up does not, such as "you can say hours or catering", "please listen",
 * a website, a key, or a voicemail's words. The same words as for a person after the menu. Call b3d73233: and a one-way
 * announcement, at any length ("Hi, this is Mike calling").
 */
export function recordedGreeting(text: string): boolean {
  const value = normalizePhoneTreeLine(text);
  return matches(RECORDED_WORDS, value) || matches(MAILBOX_WORDS, value) || isOneWayAnnouncement(text);
}

/** A recording that asks for a spoken answer: "You can say hours, catering, or place an order." */
const SPOKEN_CHOICE = /\byou can (?:also )?say\b|\bsay something like\b/;

/** classifyPhoneTreeLine for a line that is a recording's, so never "person". One that asks for an answer is a menu. */
export function classifyRecordedLine(text: string): Exclude<PhoneTreeCue, "person"> {
  const value = normalizePhoneTreeLine(text);
  if (!value) return "hold";
  if (isMailboxGreeting(value)) return "voicemail";
  if (matches(MENU_ACTION, value) || SPOKEN_CHOICE.test(value)) return "menu";
  if (matches(HOLD, value) || matches(RECORDING, value)) return "hold";
  if (matches(MENU_SOFT, value)) return "menu";
  if (value.split(" ").length <= 2) return "hold";
  return "menu";
}

/** MENU_TO_PERSON_FIX_ENABLED (call a1401a31): the person's first line asks the caller something: "How can I help you?" */
export function asksTheCaller(text: string): boolean {
  return CALLER_ASKS.some((pattern) => pattern.test(text)) || text.includes("?");
}

/** PHONE_TREE_TASK_ANCHOR_ENABLED: a department or desk named on its own, then a question. */
const PERSON_DESK = /^(?:[a-z'&]+ ){0,3}(?:department|desk|office|team|line)[.,!]\s+[^.?!]*\?$/i;
/** PHONE_TREE_TASK_ANCHOR_ENABLED: a short "Hello?" check-in ("Hello? Are you there?"), at most six words. */
const PERSON_HELLO = /^hello\b[^.]*\?$/i;
/**
 * PHONE_TREE_TASK_ANCHOR_ENABLED: a speaker naming themselves: "this is Dana", "This is Dana", "THIS IS DANA", "my name is
 * Dana", "Dana speaking". The lead-in's case says nothing; the name's says how sure it is (selfName).
 */
const SELF_NAME_LEADS = [/\b(?:this is|my name is)\s+([A-Za-z][A-Za-z'’-]*)/gi, /\b([A-Za-z][A-Za-z'’-]*)\s+speaking\b/gi];
/** Words after "this is" that name no one: "this is a recording", "this is not valid", "this is your...". */
const SELF_NAME_STOPWORDS = new Set([
  "a", "an", "the", "not", "your", "our", "my", "his", "her", "their", "it", "that", "this", "about", "for", "regarding",
  "being", "now", "still", "correct", "right", "wrong", "to", "only", "just", "also", "important", "urgent", "who",
]);

/**
 * PHONE_TREE_TASK_ANCHOR_ENABLED: whether the line's speaker gives a name. "proper": a capitalized one ("Dana"), or any on
 * a line with no lowercase at all ("THIS IS DANA", where case tells nothing). "weak": only a lowercase one ("this is
 * dana"), which a transcript can give a name or a department ("this is claims") alike. Null: none.
 */
function selfName(line: string): "proper" | "weak" | null {
  const shouting = !/[a-z]/.test(line);
  let found: "proper" | "weak" | null = null;
  for (const pattern of SELF_NAME_LEADS) {
    for (const match of line.matchAll(pattern)) {
      const word = match[1] ?? "";
      if (SELF_NAME_STOPWORDS.has(word.toLowerCase())) continue;
      if (shouting || /^[A-Z]/.test(word)) return "proper";
      found = "weak";
    }
  }
  return found;
}
/** PHONE_TREE_TASK_ANCHOR_ENABLED: an automated system saying what it is. */
const AUTOMATED = /\b(?:automated|virtual (?:assistant|agent)|digital assistant|recorded line|this call (?:may|will) be (?:recorded|monitored))\b/i;

/**
 * PHONE_TREE_TASK_ANCHOR_ENABLED: how a speech IVR or a recording words its prompts: its questions ("Are you calling
 * about...", "Which..."), its retries ("Sorry, I didn't quite get that"), a failed check ("That number doesn't match
 * our records"), its no-input check ("Are you still there?"), and its welcome. A person can say these too, but they
 * are no evidence that one did.
 */
/**
 * PHONE_TREE_TASK_ANCHOR_ENABLED: the wording of a retry or a failed check, which a speech IVR says and a person says
 * just as often in answer to Bob ("Sorry, I didn't quite catch that."). It is evidence against a person on a line no
 * one has spoken to yet, but no proof that a person who answered is a machine.
 */
const CONVERSATIONAL_IVR = [
  /\b(?:didn't|did not) (?:quite )?(?:get|catch|understand|hear) (?:that|you|what you said)\b/i,
  /\blet's try (?:that )?again\b|\bplease try again\b/i,
  /\b(?:doesn't|does not|didn't|did not) match (?:our|the|any|what we have on|what's on) ?(?:records?|file|account)?\b/i,
  /\b(?:not a valid|is not valid|isn't valid|invalid)\b/i,
  /\b(?:could not|couldn't|cannot|can't|was unable to|we're unable to|unable to) (?:be )?(?:verify|verified|find|locate|validate|validated|confirm)\b/i,
  /\bno record of\b/i,
];

/** PHONE_TREE_TASK_ANCHOR_ENABLED: how a speech IVR's own prompts are built: its menu-like questions and asks. */
const STRUCTURAL_IVR = [
  /^(?:(?:i'm |i am )?sorry,? )?(?:are you calling|did you want|do you want|would you like|which |is this (?:about|for|regarding)|is your call|you can (?:say|also)|in a few words|briefly,? (?:tell|say|describe))/i,
  /\breason for (?:your|the) call\b/i,
  /^(?:(?:i'm |i am )?sorry,? )?are you still there\b/i,
  /\b(?:please|now) (?:say|tell me|enter)\b/i,
];

const STRONG_IVR = [...CONVERSATIONAL_IVR, ...STRUCTURAL_IVR];

/** PHONE_TREE_TASK_ANCHOR_ENABLED: a welcome, which recordings and people at a front desk both open with. */
const WEAK_IVR = [/^(?:hello,? (?:and )?)?(?:welcome|thank you for calling|thanks for calling)\b/i];

/** PHONE_TREE_TASK_ANCHOR_ENABLED: a request for a verification detail, which a person and a speech IVR word alike. */
const VERIFICATION_ASK =
  /\b(?:date of birth|birth ?date|zip(?: code)?|postal code|social security|last four|account number|claim number|policy number|member id|phone number|pin|full name|your name|address)\b/i;

/** PHONE_TREE_TASK_ANCHOR_ENABLED: what a far-end line tells of who said it. */
export type PersonReading = "person" | "ivr" | "ambiguous";

/**
 * PHONE_TREE_TASK_ANCHOR_ENABLED: who said a far-end line, read conservatively, from the evidence each way in it.
 * - "ivr": a menu action, an automated system naming itself, or a one-way announcement ("Hi, this is Mike calling
 *   from ...": the name is a recording's speaker, call b3d73233), whatever else is said; or IVR wording with no name
 *   given: a recording's or hold's copy, a speech IVR's question, retry, failed check, or no-input check ("Sorry, I
 *   didn't quite get that.", "That number doesn't match our records."), a welcome, or a verification ask with nothing
 *   a person adds ("What's your date of birth?");
 * - "person": a name given ("This is Dana.", "Thank you for calling Example Mutual, this is Dana.": a welcome is no
 *   evidence against it) with no strong IVR wording, a desk named and then a question, or a short "Hello?" check-in;
 * - "ambiguous": the evidence conflicts ("This is Dana. Sorry, I didn't quite catch that.": a name and a retry), the
 *   name is only a lowercase word ("this is dana"), or there is none either way ("How can I help you today?").
 * A tentatively live call goes back to the menu only on "ivr": an ambiguous line never takes it back. The call goes
 * live on an ambiguous line only tentatively (VoiceSession.enterPhoneTreeLive).
 */
export function readPersonLine(text: string): PersonReading {
  const line = text.replace(/\s+/g, " ").trim();
  if (!line || isMenuActionLine(line) || AUTOMATED.test(line) || isOneWayAnnouncement(line)) return "ivr";
  const name = selfName(line);
  const strong = recordedGreeting(line) || soundsLikeMenuOrHold(line) || STRONG_IVR.some((pattern) => pattern.test(line));
  const weak = WEAK_IVR.some((pattern) => pattern.test(line));
  if (name === "proper") return strong ? "ambiguous" : "person";
  if (name === "weak") return "ambiguous";
  if (strong || weak) return "ivr";
  if (PERSON_DESK.test(line) || (PERSON_HELLO.test(line) && line.split(" ").length <= 6)) return "person";
  if (VERIFICATION_ASK.test(line)) return "ivr";
  return "ambiguous";
}

/**
 * PHONE_TREE_TASK_ANCHOR_ENABLED: a line that takes a tentatively live call back to the menu (VoiceSession's false
 * start): proof of a machine, not just wording a person shares with one. A menu action or an automated system naming
 * itself, a recording's or hold's copy, or a speech IVR's structural prompt ("Are you calling about...", "Please say
 * your claim number"), with no name given against it. A retry or a failed check alone ("Sorry, I didn't quite catch
 * that.") is what a person says to Bob too: it leaves the call live, still tentative, and the next line decides.
 */
export function undoesTentativePerson(text: string, spokenTo = false): boolean {
  const line = text.replace(/\s+/g, " ").trim();
  if (!line) return false;
  if (AUTOMATED.test(line)) return true;
  // Once Bob has spoken to them, what a person says back to him (a question about his request, "Would you like me to
  // transfer you?", "Please hold while I pull that up.", "Now tell me the claim number.") reads like an IVR's wording
  // and proves nothing. Only what a person does not say does: a keypad instruction, a recording's queue copy, or a
  // transfer recording.
  if (spokenTo) return keypadAction(line) || spokenPrompt(line) || recordedQueue(line) || isTransferRecording(line) || PASSIVE_TRANSFER.test(line);
  if (isMenuActionLine(line)) return true;
  // Call b3d73233: a one-way announcement names its own speaker ("this is Mike calling"), and is a recording all the same.
  if (isOneWayAnnouncement(line)) return true;
  if (selfName(line)) return false;
  return recordedGreeting(line) || soundsLikeMenuOrHold(line) || STRUCTURAL_IVR.some((pattern) => pattern.test(line));
}

/** PHONE_TREE_TASK_ANCHOR_ENABLED: a menu action that asks for keys: "press 1", "enter ... followed by the pound key". */
const KEYPAD = /\b(?:press(?:ing)?|dial|key in|enter|pound|star key|keypad|touch[- ]tone)\b/i;

function keypadAction(line: string): boolean {
  return (isMenuActionLine(line) && KEYPAD.test(line)) || SPANISH_MENU.test(line);
}

/**
 * PHONE_TREE_TASK_ANCHOR_ENABLED: a speech IVR's spoken prompt: a menu action whose verb is "say" ("Please say your
 * claim number.", "Please say yes or no.") or Spanish "diga" ("Para español, diga español."). A person asking Bob to
 * repeat himself ("Can you say that again?") is not one, nor a person's own ask ("Now tell me the claim number.").
 */
function spokenPrompt(line: string): boolean {
  if (/\bsay (?:that|it|again|what)\b/i.test(line)) return false;
  // A person's question that asks Bob to say something ("Could you say your claim number again?", "What did you say
  // your name was?") is not a prompt: only a sentence that tells the caller to say something is.
  return isMenuActionLine(line) && line.split(/(?<=[.!?])\s+/).some((sentence) => /\b(?:say|diga)\b/i.test(sentence) && !asksBob(sentence) && !personsLater(sentence));
}

/** Words a line may open with before its own words begin: "Okay, so when you call back...". */
const LEAD_FILLER = String.raw`^(?:(?:okay|ok|so|and|um|uh)\b[,\s]*)*`;

/**
 * A lead about the person's own later call: "When you call back", "If you talk to the adjuster", "Once you get
 * through", "Next time you call".
 */
const OWN_LATER_CALL = new RegExp(`${LEAD_FILLER}(?:(?:when|whenever|once|if) you (?:call (?:back|again)|talk to|speak (?:to|with)|get through)|next time you call)\\b`, "i");

/**
 * A person's conditional about the caller's own later call or conversation ("When you call back, say your claim
 * number", "Next time you call...", "If you call back..."): advice to Bob, not a speech IVR's instruction. Any other
 * conditional lead is a speech IVR's, as before ("When finished, please say...", "Once connected...", "When prompted",
 * "If you are a provider, say provider").
 */
function personsLater(sentence: string): boolean {
  return OWN_LATER_CALL.test(sentence.trim());
}

/**
 * A question to the caller: one ending in "?", or one led by a question word or a polite ask ("Sorry, can you...").
 * "When" leads a question only with its verb ("When did you say..."): "When prompted, say..." and "When you hear the
 * tone, say..." are a speech IVR's instructions.
 */
function asksBob(sentence: string): boolean {
  return /\?\s*$/.test(sentence) || /^(?:(?:sorry|okay|ok|so|and|um|uh)\b[,\s]*)*(?:could|can|would|will|do|did|should|may|what|how|why|where|who|which|when (?:did|do|does|is|are|was|were|will|would|can|could|should))\b/i.test(sentence);
}

/**
 * PHONE_TREE_TASK_ANCHOR_ENABLED: a Spanish menu's own wording: "para español", or a keypad verb with its key ("oprima
 * dos", "marque 9"). The verb alone is English too ("the pulse of the system", "Marque is the adjuster").
 */
const SPANISH_MENU = /\bpara espa[ñn]ol\b|\b(?:oprima|marque|presione|pulse|teclee)\s+(?:(?:el|la)\s+)?(?:\d|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|asterisco|numeral|gato)\b/i;

/**
 * PHONE_TREE_TASK_ANCHOR_ENABLED: a transfer announced in the passive, as a recording does ("your call is being
 * transferred", "will be transferred"). Not a person's own "your call is transferred to me now".
 */
const PASSIVE_TRANSFER = /\byour call (?:is being|will be|has been) (?:transferred|connected|routed|forwarded)\b(?! to (?:me|us)\b)/i;

/**
 * PHONE_TREE_TASK_ANCHOR_ENABLED: a person's own question to the caller that reads as a menu line ("Claims department.
 * What is the claim number?", "Hello? Are you there?"): a confirmed person's reading, and it asks the caller something.
 */
export function personQuestion(text: string): boolean {
  return readPersonLine(text) === "person" && asksTheCaller(text);
}

/** The speaker's own doing: "I had to press mute", "I can enter that for you", "let me dial her". */
const OWN_DOING = /\b(?:i|let me)\b/i;

/**
 * PHONE_TREE_RECORDING_FIX_ENABLED: a prompt for keys ("For sales, press 1.", "Please enter your account number followed
 * by the pound key.", "oprima dos"), in a sentence that tells the caller to. A sentence that is the speaker's own
 * doing, a question of theirs, or advice about a later call is a person's, whatever key word it has: "Sorry, I had to
 * press mute.", "Did you dial the right extension?".
 */
function asksForKeys(line: string): boolean {
  if (SPANISH_MENU.test(line)) return true;
  if (!isMenuActionLine(line)) return false;
  return line.split(/(?<=[.!?])\s+/).some((sentence) => KEYPAD.test(sentence) && !asksBob(sentence) && !personsLater(sentence) && !OWN_DOING.test(sentence));
}

/**
 * PHONE_TREE_RECORDING_FIX_ENABLED: a speech IVR's examples of what to say ("You can say things like billing or
 * claims.", "Say something like, I have a billing question."), in a sentence that tells the caller to. Not a person's
 * agreement ("You can say that again."), a question of hers, or advice about a later call.
 */
function givesWordsToSay(line: string): boolean {
  if (/\bsay (?:that|it|again|what)\b/i.test(line)) return false;
  return line.split(/(?<=[.!?])\s+/).some((sentence) => SPOKEN_CHOICE.test(normalizePhoneTreeLine(sentence)) && !asksBob(sentence) && !personsLater(sentence));
}

/**
 * PHONE_TREE_RECORDING_FIX_ENABLED (call b3d73233): a line read as a person's waits for their turn to end, and they go
 * on. `added` is what they went on to say, and `turn` their turn so far with it. True when that shows the line was a
 * recording's first words: the turn is a one-way announcement now ("Hi, this is Mike." and then "I'm calling about
 * your policy."), or the added words are what a person who picked up does not say: a key or a spoken answer asked
 * for, an automated system naming itself, a recording's queue copy, a transfer a recording announces (what undoes a
 * person Bob has spoken to, undoesTentativePerson), or a mailbox's cue to record ("after the tone").
 *
 * What a person says next is none of these, whatever words it shares with a voicemail, a hold, or a menu: "Dana is
 * away from her desk.", "The office is closed today.", "One moment please.", "What is your name?", "Yes?", "Sorry, I
 * had to press mute.", "All of our agents are busy, but I can help you." On main the call is live by then, and those
 * are a live person's lines; they are read as such once the call is live. A miss here is no worse than main: the call
 * goes live as it does there.
 */
export function recordingGoesOn(turn: string, added: string): boolean {
  if (isOneWayAnnouncement(turn)) return true;
  if (voicemailCue(added, true) != null) return true;
  const line = added.replace(/\s+/g, " ").trim();
  if (!line) return false;
  if (AUTOMATED.test(line) || spokenPrompt(line) || givesWordsToSay(line) || isTransferRecording(line) || PASSIVE_TRANSFER.test(line)) return true;
  return asksForKeys(line) || recordingsQueueCopy(line);
}

/**
 * PHONE_TREE_RECORDING_FIX_ENABLED: queue copy as a recording says it. With her own doing in it ("All of our agents
 * are busy, but I can help you.") it is what a person says: no sign of a recording while her line waits, and no hold
 * of a queue's when that sentence is read once the call is live.
 */
export function recordingsQueueCopy(text: string): boolean {
  const line = text.replace(/\s+/g, " ").trim();
  return recordedQueue(line) && !OWN_DOING.test(line);
}

/** Words that check whether anyone is there, or ask something: "Hello?", "Are you there?", "Sorry?" */
const CHECK_IN = /^(?:hello|hi|hey|yes|sorry|what|pardon|excuse me|you there|are you (?:still )?there|anyone there)\b/;

/** MENU_TO_PERSON_FIX_ENABLED (call 50644666): the callee checks in or asks, so Bob's goodbye is not the end yet. */
export function checksIn(text: string): boolean {
  const value = normalizePhoneTreeLine(text);
  if (!value || isNonSpeechTranscript(value)) return false;
  return value.includes("?") || CHECK_IN.test(value);
}
