import { foldVi } from "../compliance/phrases-vi.js";
import type { MenuOption } from "./phone-tree.js";

// Vietnamese mode only (VIETNAMESE_MODE_ENABLED and a Vietnamese call). A language menu can say
// "Tiếng Việt, bấm số 3", "tieng viet bam 3", or "For Vietnamese, press 3". Text is folded first,
// so accents do not matter.

const KEY_WORDS: Record<string, string> = {
  khong: "0",
  mot: "1",
  hai: "2",
  ba: "3",
  bon: "4",
  tu: "4",
  nam: "5",
  sau: "6",
  bay: "7",
  tam: "8",
  chin: "9",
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
};
const PRESS = new RegExp(
  String.raw`\b(?:bam|nhan|press|dial|push|select|enter|choose)\s+(?:(?:so|phim|nut|the)\s+){0,2}(\d|${Object.keys(KEY_WORDS).join("|")})(?![a-z0-9])`,
  "g",
);
// "Xin bấm số 3", "quý khách vui lòng nhấn phím 3": polite words around the key are not its label.
const FILLER = String.raw`(?:xin|vui long|lam on|hay|moi|quy khach|quy vi|ban|anh chi|please|then|or|and|hoac|va)`;
const TRAILING_FILLER = new RegExp(String.raw`(?:^|\s)${FILLER}$`);
const LEADING_FILLER = new RegExp(String.raw`^${FILLER}(?:\s|$)`);

function trimFiller(text: string): string {
  let out = text.trim();
  for (let before = ""; before !== out; ) {
    before = out;
    out = out.replace(TRAILING_FILLER, "").replace(LEADING_FILLER, "").trim();
  }
  return out;
}

const LANGUAGES: [RegExp, string][] = [
  [/\btieng viet\b|\bviet ngu\b|\bvietnamese\b/, "vi"],
  [/\btieng anh\b|\benglish\b/, "en"],
  [/\btieng tay ban nha\b|\bspanish\b|\bespanol\b/, "es"],
  [/\btieng hoa\b|\btieng trung\b|\bchinese\b|\bmandarin\b|\bcantonese\b/, "zh"],
  [/\btieng han\b|\bkorean\b/, "ko"],
  [/\btieng phap\b|\bfrench\b/, "fr"],
];

/** The language an option names, in Vietnamese or English words. */
export function vietnameseMenuLanguage(label: string): string | null {
  const value = foldVi(label);
  return LANGUAGES.find(([pattern]) => pattern.test(value))?.[1] ?? null;
}

// "Luật sư", "văn phòng luật", "công ty luật", "hãng luật", or "pháp lý", with or without accents.
const LEGAL_WORDS = /\b(?:luat su|van phong luat|cong ty luat|hang luat|phap l[iy])\b/;

/** A lawyer, law firm, or legal option in Vietnamese words. The session never presses one. */
export function vietnameseLegalOption(label: string): boolean {
  return LEGAL_WORDS.test(foldVi(label));
}

/**
 * Keys a menu line offers, read with Vietnamese press words as well as English ones. The label is
 * the words before the key ("tiếng Việt bấm số 3"), after it when the key comes first ("xin bấm số
 * 3 cho tiếng Việt"), or the clause before ("Tiếng Việt, quý khách vui lòng bấm phím số 3").
 */
export function vietnameseMenuOptions(text: string): MenuOption[] {
  const options: MenuOption[] = [];
  let previous = "";
  for (const raw of foldVi(text).split(/[.;!?,]+/)) {
    const clause = raw.trim();
    const presses = [...clause.matchAll(PRESS)];
    if (presses.length === 0) {
      previous = clause;
      continue;
    }
    // Key first ("bấm số 3 cho tiếng Việt") when only polite words come before the first key.
    const keyFirst = !trimFiller(clause.slice(0, presses[0].index ?? 0));
    presses.forEach((press, at) => {
      const start = press.index ?? 0;
      const from = at === 0 ? 0 : (presses[at - 1].index ?? 0) + presses[at - 1][0].length;
      const to = at + 1 < presses.length ? (presses[at + 1].index ?? clause.length) : clause.length;
      const before = trimFiller(clause.slice(from, start));
      const after = trimFiller(clause.slice(start + press[0].length, to));
      const label = (keyFirst ? after || before : before || after) || (at === 0 ? previous : "");
      const key = KEY_WORDS[press[1]] ?? press[1];
      if (label && !options.some((option) => option.key === key)) options.push({ key, label });
    });
    previous = "";
  }
  return options;
}

/**
 * In a menu of only language options, read in Vietnamese and English words, the Vietnamese key.
 * The English reading of the menu comes first, so its keys and labels are kept.
 */
export function vietnameseMenuChoice(lines: string[], options: MenuOption[]): MenuOption | null {
  const all = [...options];
  for (const line of lines) {
    for (const option of vietnameseMenuOptions(line)) {
      if (!all.some((known) => known.key === option.key)) all.push(option);
    }
  }
  if (all.length === 0 || !all.every((option) => vietnameseMenuLanguage(option.label))) return null;
  return all.find((option) => vietnameseMenuLanguage(option.label) === "vi") ?? null;
}

// Words for saying nothing. "chờ" and "đợi" (wait) keep their accents, so "cho" (for, give) is not one.
const QUIET_WORDS_VI = [
  "im lặng",
  "lặng im",
  "yên lặng",
  "không trả lời",
  "không nói gì",
  "không phản hồi",
  "tạm dừng",
  "chờ",
  "đợi",
  "im lang",
  "khong tra loi",
  "khong noi gi",
  "khong phan hoi",
  "tam dung",
].join("|");

/** A whole line that is one aside about saying nothing: "(im lặng)", "*chờ*", "[không trả lời]". */
const QUIET_ASIDE_VI = new RegExp(String.raw`^[[(<*]+[^\])>*]*(?<!\p{L})(?:${QUIET_WORDS_VI})(?!\p{L})[^\])>*]*[\])>*]+[.!…]*$`, "u");

/**
 * Vietnamese mode only: isNonSpeechPlaceholder for a caption the model writes in Vietnamese, such as
 * "Im lặng." or "(không trả lời)". Only the whole line counts: "Im lặng là vàng" and "(im lặng) Nhân
 * viên." are speech.
 */
export function isNonSpeechPlaceholderVi(text: string): boolean {
  const value = text.trim().toLowerCase().normalize("NFC");
  if (!value) return false;
  return QUIET_ASIDE_VI.test(value) || /^(?:im lặng|im lang)[.!…]*$/u.test(value);
}
