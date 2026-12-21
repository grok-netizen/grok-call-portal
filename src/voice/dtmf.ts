import { encodeMulaw } from "./beep.js";

/** Twilio's `<Play digits>` cap. One tool call can send another string after this. */
export const DTMF_MAX_LENGTH = 32;
const SAMPLE_RATE = 8000;
/** `w` is Twilio's half-second pause. */
const PAUSE_MS = 500;

/** How in-band keys sound: each tone's length, the gap after it, and each frequency's share of full scale. */
export interface ToneShape {
  toneMs: number;
  gapMs: number;
  level: number;
}

/** Today's in-band keys. */
const TONES_TODAY: ToneShape = { toneMs: 160, gapMs: 80, level: 0.35 };

/**
 * DTMF_OUT_OF_BAND_ENABLED, when Twilio would not play the keys: longer and softer, so a menu's detector hears a
 * whole key and nothing clips (call 27b268cb). The pair peaks just under 0.2 of full scale after μ-law.
 */
export const SOFT_TONES: ToneShape = { toneMs: 250, gapMs: 80, level: 0.095 };

const TONES: Record<string, [number, number]> = {
  "1": [697, 1209],
  "2": [697, 1336],
  "3": [697, 1477],
  "4": [770, 1209],
  "5": [770, 1336],
  "6": [770, 1477],
  "7": [852, 1209],
  "8": [852, 1336],
  "9": [852, 1477],
  "*": [941, 1209],
  "0": [941, 1336],
  "#": [941, 1477],
};

/** One or two menu keys, optional pauses, and one trailing pound. */
const MENU_KEY = /^w*[0-9*#]{1,2}w*#?$/;
const MENU_ANSWER_GAP_MS = 8_000;
const MENU_REPEAT_MS = 120_000;

export { MENU_ANSWER_GAP_MS, MENU_REPEAT_MS };

export function redactDigitRuns(text: string): string {
  return text.replace(/\d{4,}/g, "####");
}

/** One or two menu keys, not a number such as a policy or claim number. */
export function isMenuKeys(digits: string): boolean {
  return MENU_KEY.test(digits);
}

/** Menu keys are stored as pressed. Longer numbers keep only a length and the last two digits. */
export function redactDtmfEvent(digits: string): string {
  if (MENU_KEY.test(digits)) return digits;
  const only = digits.replace(/\D/g, "");
  return `len=${only.length} …${only.slice(-2)}`;
}

/**
 * Digit groups in notes or a keypad string.
 * Dashes, dots, slashes, and parentheses join one number (`123-45-6789`).
 * Spaces do not, so `555 123 4567` and `482913` stay separate tokens.
 */
export function digitRuns(text: string): string[] {
  const collapsed = text.replace(/(\d)[.\-()/]+(?=\d)/g, "$1");
  return collapsed.match(/\d+/g) ?? [];
}

/**
 * Digit groups split by any mix of spaces, dashes, or dots, as a number is typed:
 * `4920-1177 3065.0018`. A dot then a space ends a sentence, so it ends the number.
 */
const WRITTEN_NUMBER = /\d+(?:(?:[\s\-\u2010-\u2015]+|\.)\d+)*/g;

/** Digit groups joined by single spaces or dashes, as a number is read out. */
const SPOKEN_NUMBER = /\d+(?:[ -]\d+)*/g;

/** The lengths the guards hold back: an SSN shape, and a card shape. */
function heldBackLength(length: number): boolean {
  return length === 9 || (length >= 13 && length <= 19);
}

/**
 * Contiguous runs, plus a card written as four groups of four and an SSN written 3 2 4. A 9 or
 * 13 to 19 digit number typed with any mix of spaces, dashes, dots, or a leading # is also kept
 * whole, so the guards find the exact number however it was typed. Other spaced runs stay split.
 */
export function normalizedNumberTokens(text: string): string[] {
  const tokens = new Set<string>(digitRuns(text));
  for (const match of text.match(/\b\d{4}(?: \d{4}){3}\b/g) ?? []) tokens.add(match.replace(/\D/g, ""));
  for (const match of text.match(/\b\d{3} \d{2} \d{4}\b/g) ?? []) tokens.add(match.replace(/\D/g, ""));
  for (const match of text.match(WRITTEN_NUMBER) ?? []) {
    const digits = match.replace(/\D/g, "");
    if (heldBackLength(digits.length)) tokens.add(digits);
  }
  return [...tokens];
}

export function numbersListedIn(goal: string, notes: string): Set<string> {
  return new Set([...normalizedNumberTokens(goal), ...normalizedNumberTokens(notes)]);
}

/**
 * True when speech contains a card-shaped number or a 9-digit SSN-shaped run that is not an exact
 * number from the goal or notes. Spaces and dashes inside the spoken run are ignored for the
 * comparison. A run of 13 to 19 digits is card-shaped only when it, or a stretch of it, passes the
 * Luhn check, so a claim number that fails it is spoken. A run longer than 19 digits can hide a
 * card, so it is held back unless it is listed.
 */
export function speechHasUnlistedSensitiveNumber(text: string, allowed: ReadonlySet<string>): boolean {
  for (const run of text.match(SPOKEN_NUMBER) ?? []) {
    const groups = run.split(/[ -]/);
    const digits = groups.join("");
    if (digits.length < 13 || allowed.has(digits)) continue;
    if (digits.length > 19 || holdsCardNumber(groups)) return true;
  }
  for (const match of text.match(/\b\d{3}[ -]\d{2}[ -]\d{4}\b/g) ?? []) {
    const digits = match.replace(/\D/g, "");
    if (digits.length === 9 && !allowed.has(digits)) return true;
  }
  for (const match of text.match(/(?<!\d)\d{9}(?!\d)/g) ?? []) {
    if (!allowed.has(match)) return true;
  }
  return false;
}

function luhnOk(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0 && digits.length > 0;
}

function luhnCard(digits: string): boolean {
  return digits.length >= 13 && digits.length <= 19 && luhnOk(digits);
}

/**
 * A spoken run holds a card when the whole run passes the Luhn check, or a stretch of groups of
 * three or more digits does. A card read out with a CVV or an expiry after it is still caught.
 * Digits read one or two at a time are judged only as the whole run.
 */
function holdsCardNumber(groups: string[]): boolean {
  if (luhnCard(groups.join(""))) return true;
  for (let start = 0; start < groups.length; start += 1) {
    let stretch = "";
    for (let end = start; end < groups.length && groups[end].length >= 3; end += 1) {
      stretch += groups[end];
      if (stretch.length > 19) break;
      if (luhnCard(stretch)) return true;
    }
  }
  return false;
}

const UNLISTED_DIGIT_CAP = 2;

function sensitiveDigitRun(group: string, noteRuns: Set<string>): string | null {
  if (group.length === 9 && !noteRuns.has(group)) {
    return "A 9-digit number is refused unless that exact number is in the notes.";
  }
  if (group.length >= 13 && group.length <= 19 && luhnOk(group) && !noteRuns.has(group)) {
    return "A card number is refused unless that exact number is in the notes.";
  }
  return null;
}

/**
 * A menu key is one plain press of one or two keys. Anything else is a number
 * entry: every group of 3 or more digits must be in the goal or notes, and
 * digits that are not part of such a group may total at most 2. A 9-digit run
 * or a Luhn-valid card, including digits joined across pauses and stars, is
 * sent only when that exact run is in the notes. Spaces in the notes keep
 * neighboring numbers apart.
 */
export function assessDtmf(
  digits: string,
  goal: string,
  notes: string,
): { ok: true; kind: "menu" | "listed" } | { ok: false; reason: string } {
  if (MENU_KEY.test(digits)) return { ok: true, kind: "menu" };
  const groups = digitRuns(digits);
  const noteRuns = new Set(normalizedNumberTokens(notes));
  const allowed = new Set([...normalizedNumberTokens(goal), ...noteRuns]);
  const joined = groups.join("");
  if (!joined) {
    return { ok: false, reason: "Only a menu key, or a number written in the goal or notes, can be entered." };
  }
  const joinedSensitive = sensitiveDigitRun(joined, noteRuns);
  if (joinedSensitive) return { ok: false, reason: joinedSensitive };
  let unlisted = 0;
  for (const group of groups) {
    const sensitive = sensitiveDigitRun(group, noteRuns);
    if (sensitive) return { ok: false, reason: sensitive };
    if (group.length >= 3 && allowed.has(group)) continue;
    if (group.length >= 3) {
      return { ok: false, reason: "Only a menu key, or a number written in the goal or notes, can be entered." };
    }
    unlisted += group.length;
  }
  if (unlisted > UNLISTED_DIGIT_CAP) {
    return { ok: false, reason: "Only a menu key, or a number written in the goal or notes, can be entered." };
  }
  return { ok: true, kind: "listed" };
}

export function parseDtmfDigits(
  value: unknown,
): { ok: true; digits: string } | { ok: false; message: string } {
  if (typeof value !== "string") {
    return { ok: false, message: "digits must be a string of 0-9, *, #, and w." };
  }
  const digits = value.replace(/[\s-]+/g, "").replace(/W/g, "w");
  if (!digits) return { ok: false, message: "digits must include at least one key." };
  if (digits.length > DTMF_MAX_LENGTH) {
    return { ok: false, message: `digits must be at most ${DTMF_MAX_LENGTH} characters.` };
  }
  if (!/^[0-9*#w]+$/.test(digits)) {
    return { ok: false, message: "digits may only contain 0-9, *, #, and w." };
  }
  return { ok: true, digits };
}

export function dtmfDurationMs(digits: string, shape: ToneShape = TONES_TODAY): number {
  let ms = 0;
  for (const key of digits) ms += key === "w" ? PAUSE_MS : shape.toneMs + shape.gapMs;
  return ms;
}

/** In-band DTMF as 8 kHz μ-law. Played on the live media stream so Twilio does not replace the call. */
export function dtmfMulaw(digits: string, shape: ToneShape = TONES_TODAY): Uint8Array {
  const samples = new Int16Array(Math.round((dtmfDurationMs(digits, shape) * SAMPLE_RATE) / 1000));
  let offset = 0;
  for (const key of digits) {
    if (key === "w") {
      offset += Math.round((PAUSE_MS * SAMPLE_RATE) / 1000);
      continue;
    }
    const pair = TONES[key];
    if (!pair) continue;
    const toneCount = Math.round((shape.toneMs * SAMPLE_RATE) / 1000);
    writeTone(samples, offset, toneCount, pair[0], pair[1], shape.level);
    offset += toneCount + Math.round((shape.gapMs * SAMPLE_RATE) / 1000);
  }
  return encodeMulaw(samples);
}

function writeTone(out: Int16Array, offset: number, count: number, lowHz: number, highHz: number, level: number): void {
  const scale = level * 32767;
  for (let i = 0; i < count && offset + i < out.length; i += 1) {
    const t = i / SAMPLE_RATE;
    const sample = Math.sin(2 * Math.PI * lowHz * t) + Math.sin(2 * Math.PI * highHz * t);
    out[offset + i] = Math.round(sample * scale);
  }
}
