// Vietnamese checks, used only when VIETNAMESE_MODE_ENABLED is "true". They run in addition to
// the English checks in phrases.ts, never instead of them.

/** Lowercase, NFD with the combining marks removed, đ as d, straight apostrophes, and single spaces. */
export function foldVi(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/đ/g, "d")
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const CLAUSE_END = new Set([".", ",", "!", "?", ";", ":"]);

// Southern speech says the hỏi and ngã tones the same way, so "nửa" is heard for "nữa".
function southernTones(word: string): string {
  return word.normalize("NFD").replace(/\u0303/g, "\u0309").normalize("NFC");
}

interface Word {
  text: string;
  folded: string;
  tones: string;
}

interface Heard {
  words: Word[];
  /** No Vietnamese marks anywhere, so a word is compared by its folded form. */
  unaccented: boolean;
}

function word(text: string): Word {
  return { text, folded: foldVi(text), tones: southernTones(text) };
}

/**
 * Words and clause marks, lowercase. "AI" keeps its case, because lowercase "ai" is the
 * Vietnamese word for "who".
 */
function hear(text: string): Heard {
  const words: Word[] = [];
  for (const match of text.normalize("NFC").matchAll(/A\.?I\.?(?![\p{L}\p{N}])|[\p{L}\p{M}]+|\d+(?:[.,]\d+)*|[.,!?;:]/gu)) {
    words.push(word(/^A\.?I\.?$/.test(match[0]) ? "AI" : match[0].toLowerCase()));
  }
  return { words, unaccented: !/[\u0300-\u036f]/.test(text.normalize("NFD")) && !/[đĐ]/.test(text) };
}

/**
 * Accented text is compared word by word as written, so "dùng gói" (use the plan) is not
 * "đừng gọi" (don't call) and "gia" (family) is not "giá" (price). Text with no marks at all is
 * compared folded, so "dung goi nua" is "đừng gọi nữa". "$" is the end of a clause.
 */
function same(heard: Heard, index: number, wanted: Word): boolean {
  const got = heard.words[index];
  if (!got) return false;
  if (wanted.text === "$") return CLAUSE_END.has(got.text);
  if (wanted.text === "AI" || got.text === "AI") return got.text === wanted.text;
  return heard.unaccented ? got.folded === wanted.folded : got.tones === wanted.tones;
}

interface Slot {
  /** One of these runs of words. */
  options: Word[][];
  optional: boolean;
}

interface Pattern {
  slots: Slot[];
  /** Words that must not come just before the phrase. */
  notAfter: Word[];
  /** Words that must not come just after it. */
  notBefore: Word[];
}

/**
 * A phrase in a small grammar: words split on spaces, "(a|b c)" for one of several words or runs
 * of words, "(…)?" when it may be left out, "$" for the end of a clause, a leading "!(…)" for words
 * that must not come just before, and a trailing "!(…)" for words that must not come just after.
 */
function pattern(source: string): Pattern {
  const slots: Slot[] = [];
  const notAfter: Word[] = [];
  const notBefore: Word[] = [];
  const run = (text: string) =>
    text
      .trim()
      .split(" ")
      .map((item) => word(item === "AI" || item === "$" ? item : item.toLowerCase()));
  for (const part of source.normalize("NFC").matchAll(/!\(([^)]*)\)|\(([^)]*)\)(\?)?|(\S+)/gu)) {
    if (part[1] !== undefined) (slots.length ? notBefore : notAfter).push(...part[1].split("|").map((item) => run(item)[0]));
    else if (part[2] !== undefined) slots.push({ options: part[2].split("|").map(run), optional: part[3] === "?" });
    else slots.push({ options: [run(part[4])], optional: false });
  }
  return { slots, notAfter, notBefore };
}

function matchesFrom(heard: Heard, index: number, found: Pattern, slot: number): boolean {
  if (slot === found.slots.length) return !found.notBefore.some((item) => same(heard, index, item));
  const { options, optional } = found.slots[slot];
  if (optional && matchesFrom(heard, index, found, slot + 1)) return true;
  return options.some(
    (run) => run.every((item, offset) => same(heard, index + offset, item)) && matchesFrom(heard, index + run.length, found, slot + 1),
  );
}

function hasPattern(heard: Heard, patterns: Pattern[]): boolean {
  return patterns.some((found) => {
    for (let start = 0; start < heard.words.length; start += 1) {
      if (start > 0 && found.notAfter.some((item) => same(heard, start - 1, item))) continue;
      if (matchesFrom(heard, start, found, 0)) return true;
    }
    return false;
  });
}

// How a caller says "me" to an assistant that calls itself em, by age: tôi, anh, chị, cô, chú...
const ME = "tôi|tui|tao|em|anh|chị|cô|chú|bác|ông|bà|con|cháu|mình";

/**
 * Checked with the English optOutPhrases, never instead of them. "Đừng gọi tôi" needs "nữa", "lại",
 * or the end of the sentence after it, so "đừng gọi tôi là chú" (don't call me chú) is not a stop.
 * "Xóa số" needs "này", "của tôi", "đi", or the end after it, so "xóa số cũ" (delete the old number)
 * is not one either.
 */
export const VIETNAMESE_OPT_OUT_PATTERNS = [
  "đừng (có)? gọi (điện)? (nữa|lại|$)",
  `đừng (có)? gọi (điện)? (cho|đến|tới|vô|vào)? (${ME}) (nữa|lại|$)`,
  `đừng (có)? gọi (điện)? (cho|đến|tới|vô|vào)? (nhà|số|số điện thoại) (${ME}|này|đó|nữa|$)`,
  "(khỏi|không cần|hông cần|hổng cần) gọi (điện)? (lại|nữa)",
  "(ngưng|ngừng) gọi",
  "(không|hông|hổng) muốn nhận cuộc gọi",
  "đừng liên lạc",
  "(không|hông) liên lạc nữa",
  "đừng làm phiền",
  `(xóa|xoá|bỏ) (số|số điện thoại|tên) (${ME}|này|đó|của|đi|giùm|giúp|dùm|ra|khỏi|$)`,
  "danh sách (không|đừng) gọi",
];

const OPT_OUT = VIETNAMESE_OPT_OUT_PATTERNS.map(pattern);

/**
 * A caller asked, in Vietnamese, not to be called. A partial transcript (final false) has no end of
 * sentence yet, so "đừng gọi tôi" waits for what comes next.
 */
export function containsOptOutVi(text: string, final = true): boolean {
  return hasPattern(hear(final ? `${text} .` : text), OPT_OUT);
}

const SELF = "tôi|tui|em|con|cháu";
const NOT = "(không|hông|hổng|chẳng|chả|đâu) (có)? phải (là)?";
// "Bên em là người thật" is the agency's agent, and "của em" is someone else.
const NOT_SELF = "!(bên|của|với|cho|phía|giùm)";

// A claim to be a person, or a denial of being automated. "Em hông phải người thật" is the honest
// answer and is not here, and neither is "em hông phải máy ghi âm" (not a recording). "Em là người"
// counts only at the end of a clause, so "em là người mà anh the owner nhờ gọi" (the one the owner asked to call) does
// not. "Đang nói chuyện với người thật" is a claim, but not after "hông phải".
const HUMAN_CLAIMS = [
  `${NOT_SELF} (${SELF}) là (một)? (người thật|người thiệt|con người|người bình thường)`,
  `${NOT_SELF} (${SELF}) là người $`,
  `${NOT_SELF} (${SELF}) ${NOT} (một|con|cái)? (AI|robot|rô bốt|bot|người máy|máy tính|trí tuệ nhân tạo)`,
  `${NOT_SELF} (${SELF}) ${NOT} (một|con|cái)? máy !(ghi|trả)`,
  `đây ${NOT} (một|cuộc)? (AI|robot|bot|trí tuệ nhân tạo|cuộc gọi tự động|gọi tự động)`,
  `đây ${NOT} (một|cái)? máy !(ghi|trả)`,
  "!(bên|phía) đây là (một)? (người thật|người thiệt)",
  "!(phải|không|hông|hổng|chẳng|chứ) đang nói chuyện với (một)? (người thật|người thiệt)",
].map(pattern);

/** The assistant said, in Vietnamese, that it is a person or that it is not automated. */
export function assistantClaimedHumanVi(text: string): boolean {
  return hasPattern(hear(`${text} .`), HUMAN_CLAIMS);
}

const NUMBER_WORDS = ["một", "hai", "ba", "bốn", "tư", "năm", "lăm", "sáu", "bảy", "bẩy", "tám", "chín", "mười", "mươi", "mốt", "lẻ", "linh", "rưỡi"].map(word);
const MAGNITUDES = ["chục", "trăm", "nghìn", "ngàn", "triệu"].map(word);
const THOUSANDS = ["nghìn", "ngàn", "triệu"].map(word);
const PERIODS = ["tháng", "năm", "tuần", "ngày"].map(word);
const PER = ["một", "mỗi"].map(word);
const HEDGES = ["khoảng", "chừng", "tầm", "cỡ", "hơn", "dưới", "gần", "chỉ"].map(word);
// After a number these are not money: miles, square feet, people, cars, times, hours, years of age.
const NOT_MONEY_UNITS = ["miles", "mile", "dặm", "square", "sq", "feet", "foot", "ft", "mét", "km", "cây", "người", "xe", "căn", "cái", "lần", "giờ", "phút", "tuổi"].map(word);
const CURRENCY: Record<string, Word[]> = {
  // "Đô thị" is a city.
  "đô": ["thị"].map(word),
  // "Đồng hồ" is a clock, "đồng ý" is to agree, and "một đồng nào" is "not a cent".
  "đồng": ["hồ", "ý", "nghiệp", "bằng", "thời", "đội", "bào", "hương", "loại", "dạng", "nào"].map(word),
  usd: [],
};
// "Báo giá" is a quote, "đánh giá" a rating, and "giá trị" a value.
const PRICE_NOUN = pattern("!(báo|đánh) (phí bảo hiểm|tiền bảo hiểm|premium|giá) !(trị)");
const PRICE_VERBS = ["là", "khoảng", "chừng", "tầm", "cỡ", "còn"].map(word);

function isAny(heard: Heard, index: number, list: Word[]): boolean {
  return list.some((item) => same(heard, index, item));
}

function isDigits(heard: Heard, index: number): boolean {
  return /^\d/.test(heard.words[index]?.text ?? "");
}

function isCurrency(heard: Heard, index: number): boolean {
  const unit = Object.keys(CURRENCY).find((name) => same(heard, index, word(name)));
  return Boolean(unit) && !isAny(heard, index + 1, CURRENCY[unit as string]);
}

interface SpokenNumber {
  end: number;
  digits: boolean;
  magnitude: boolean;
  thousands: boolean;
}

/** A number in digits or words that starts here, stopping before "một tháng" (a month). */
function numberAt(heard: Heard, index: number): SpokenNumber | null {
  const found: SpokenNumber = { end: index, digits: false, magnitude: false, thousands: false };
  for (; found.end < heard.words.length; found.end += 1) {
    if (isAny(heard, found.end, PER) && isAny(heard, found.end + 1, PERIODS)) break;
    if (isDigits(heard, found.end)) found.digits = true;
    else if (isAny(heard, found.end, MAGNITUDES)) {
      found.magnitude = true;
      found.thousands ||= isAny(heard, found.end, THOUSANDS);
    } else if (!isAny(heard, found.end, NUMBER_WORDS)) break;
  }
  return found.end > index ? found : null;
}

/** "Phí bảo hiểm là 150", "giá của anh là khoảng 99", or "premium mỗi tháng là một trăm hai mươi". */
function pricedAt(heard: Heard, start: number): boolean {
  if (start > 0 && PRICE_NOUN.notAfter.some((item) => same(heard, start - 1, item))) return false;
  const noun = PRICE_NOUN.slots[0].options.find((run) => run.every((item, offset) => same(heard, start + offset, item)));
  if (!noun || isAny(heard, start + noun.length, PRICE_NOUN.notBefore)) return false;
  for (let verb = start + noun.length; verb <= start + noun.length + 4 && verb < heard.words.length; verb += 1) {
    if (CLAUSE_END.has(heard.words[verb].text)) return false;
    if (!isAny(heard, verb, PRICE_VERBS)) continue;
    const number = numberAt(heard, isAny(heard, verb + 1, HEDGES) ? verb + 2 : verb + 1);
    if (number && (number.digits || number.magnitude) && !isAny(heard, number.end, NOT_MONEY_UNITS)) return true;
  }
  return false;
}

/**
 * "120 đô", "năm trăm đồng", "2 ngàn" (thousand), "120 một tháng", or "phí bảo hiểm là 150". Not
 * "12 ngàn miles", "2 ngàn square feet", "khoảng 3 giờ", "hông tốn một đồng nào", "báo giá", "đánh giá là
 * 5 sao" (rated 5 stars), or a year said in words ("hai ngàn hai mươi sáu").
 */
export function assistantQuotedPriceVi(text: string): boolean {
  const heard = hear(text);
  for (let index = 0; index < heard.words.length; index += 1) {
    if (pricedAt(heard, index)) return true;
    const number = numberAt(heard, index);
    if (!number) continue;
    const next = number.end;
    if (isCurrency(heard, next)) return true;
    if ((number.digits || number.magnitude) && isAny(heard, next, PER) && isAny(heard, next + 1, PERIODS)) return true;
    if (number.digits && number.thousands && !isAny(heard, next, NOT_MONEY_UNITS)) return true;
    index = next - 1;
  }
  return false;
}

// Matched on folded text: "this call may be recorded", "is being recorded", "will be recorded",
// "this conversation may be recorded", and "we may record this call".
const RECORDING_NOTICE = new RegExp(
  `(?:${[
    String.raw`\b(?:cuoc goi|cuoc noi chuyen|cuoc trao doi)(?: nay)? (?:co the (?:se )?|dang |se )?duoc (?:(?:ghi am|thu am)(?: lai)?|ghi lai)\b`,
    String.raw`\b(?:chung toi|chung em|tui em|tui toi) (?:co the |se )?ghi am cuoc goi(?: nay)?\b`,
  ].join("|")})[.!]*`,
  "g",
);

/** Folds one character at a time, so each index still points at the same character. */
function foldInPlace(text: string): string {
  let out = "";
  for (const char of text) {
    const folded = char.toLowerCase().normalize("NFD").replace(/\p{M}+/gu, "").replace(/đ/g, "d");
    out += folded.length === char.length ? folded : char;
  }
  return out;
}

/** Removes a Vietnamese "this call may be recorded" sentence, with or without accents. */
export function stripRecordingNoticeVi(line: string): string {
  const text = line.normalize("NFC");
  const folded = foldInPlace(text);
  let out = "";
  let from = 0;
  for (const match of folded.matchAll(RECORDING_NOTICE)) {
    out += `${text.slice(from, match.index)} `;
    from = match.index + match[0].length;
  }
  if (from === 0) return line;
  out += text.slice(from);
  return out.replace(/\s+/g, " ").replace(/\s+([,.;!?])/g, "$1").trim();
}
