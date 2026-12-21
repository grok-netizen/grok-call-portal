// Names of people and places in a line of text, and whether two of them are the same name heard two ways. Used for the
// transcriber's key terms (VOICE_KEYTERMS_ENABLED, follow-up 9b) and for the names Bob says back (BOB_HUMAN_ENABLED,
// follow-up 8c: on call 1f824222 Jordan said "Sam and E's" and Bob said "M and E's").

/** Capitalized words that start a sentence or a task, or name a day, a month, or a holiday, but no one and no place. */
const NOT_NAMES = new Set(
  [
    "i", "i'm", "i'll", "i'd", "i've", "a", "an", "the", "and", "but", "or", "so", "if", "when", "then", "also", "just",
    "please", "maybe", "only", "not", "no", "yes", "ok", "okay", "hi", "hello", "hey", "thanks", "thank", "sorry", "oh",
    "he", "she", "they", "we", "you", "it", "her", "his", "him", "their", "our", "my", "your", "its", "this", "that",
    "these", "those", "there", "here", "what", "who", "how", "why", "where", "which", "do", "don't", "does", "did",
    "is", "are", "was", "were", "be", "have", "has", "had", "can", "could", "will", "would", "should", "let", "let's",
    "ask", "tell", "call", "check", "see", "find", "say", "remind", "invite", "book", "confirm", "make", "get", "keep",
    "wish", "give", "leave", "talk", "chat", "catch", "go", "come", "try", "follow", "note", "notes", "goal", "mention",
    "stay", "want", "wants", "need", "needs", "like", "likes", "love", "loves", "set", "move", "cancel", "reschedule",
    "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "today", "tonight", "tomorrow",
    "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november",
    "december", "halloween", "christmas", "thanksgiving", "easter", "new", "year", "years", "eve", "am", "pm",
  ],
);

/** Lowercase words that join the words of one name: "Sam and E's", "Bank of America", "Casa de la Luz". */
const JOINERS = new Set(["and", "&", "of", "de", "del", "la", "le", "the", "van", "von", "da", "di"]);

function capitalized(word: string): boolean {
  return /^\p{Lu}/u.test(word);
}

function bare(word: string): string {
  return word.toLowerCase().replace(/['’]s$/u, "");
}

/** A joiner at `index` joins a name when, past any more joiners ("de la"), a capitalized word comes next. */
function joinsName(words: readonly string[], index: number): boolean {
  let next = index + 1;
  while (next < words.length && JOINERS.has(words[next].toLowerCase())) next += 1;
  return capitalized(words[next] ?? "");
}

/**
 * The names in a line, in the order said: runs of capitalized words, joined by "and", "of", and the like, a possessive
 * ending the run ("Tam and Phi's"). A run of one word that starts a sentence is a sentence's first word, not a name,
 * unless `firstWords`, and a word that names no one ("Ask", "Saturday", "Halloween") never is.
 */
export function namesIn(text: string, options: { firstWords?: boolean } = {}): string[] {
  const out: string[] = [];
  const sentences = text.normalize("NFC").replace(/[’‘]/g, "'").split(/(?<=[.!?:;])\s+|\n+/u);
  for (const sentence of sentences) {
    const raw = sentence.split(/\s+/u).filter(Boolean);
    // A comma, a semicolon, or a closing bracket after a word ends a name there: "Invite Tam, Phi" is two names.
    const breaks = new Set<number>();
    const words: string[] = [];
    for (const token of raw) {
      const word = token.replace(/^[^\p{L}\p{N}&]+|[^\p{L}\p{N}']+$|'$/gu, "");
      if (!word) continue;
      if (/[,;)\]]["'”’]?$/u.test(token)) breaks.add(words.length);
      words.push(word);
    }
    let run: { words: string[]; start: number } | null = null;
    const close = () => {
      if (!run) return;
      // A run ends on a name word, never on a joiner, and a name word that names no one starts nothing.
      while (run.words.length > 0 && (JOINERS.has(run.words.at(-1)!.toLowerCase()) || NOT_NAMES.has(bare(run.words.at(-1)!)))) run.words.pop();
      while (run.words.length > 0 && NOT_NAMES.has(bare(run.words[0]))) {
        run.words.shift();
        run.start += 1;
        while (run.words.length > 0 && JOINERS.has(run.words[0].toLowerCase())) {
          run.words.shift();
          run.start += 1;
        }
      }
      // `firstWords`: a turn of theirs that is only a name ("Sam.") names it, so a sentence's first word may be one.
      const single = run.words.length === 1;
      if (run.words.length > 0 && !(single && run.start === 0 && !options.firstWords)) out.push(run.words.join(" "));
      run = null;
    };
    words.forEach((word, index) => {
      if (capitalized(word) && /\p{L}/u.test(word)) {
        if (!run) run = { words: [], start: index };
        run.words.push(word);
        if (/'s$/u.test(word) || breaks.has(index)) close();
      } else if (run && JOINERS.has(word.toLowerCase()) && joinsName(words, index)) {
        run.words.push(word);
      } else {
        close();
      }
    });
    close();
  }
  return out;
}

/** A name's letters alone, for comparing: "Sam and E's" is "samandes". */
export function foldedName(name: string): string {
  return name.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const kept = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = kept;
    }
  }
  return row[b.length];
}

/**
 * Two ways of hearing one name: not the same, but a few letters apart ("M and E's" and "Sam and E's", "Jordan" and
 * "Mari"). Names of three letters or fewer are never judged: too little to go on.
 */
export function soundsLike(a: string, b: string): boolean {
  const x = foldedName(a);
  const y = foldedName(b);
  if (x === y || Math.min(x.length, y.length) < 3) return false;
  const longest = Math.max(x.length, y.length);
  return distance(x, y) <= Math.max(1, Math.floor(longest / 3));
}
