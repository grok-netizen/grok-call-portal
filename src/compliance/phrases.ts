function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function containsOptOut(text: string, phrases: string[]): boolean {
  const haystack = normalize(text);
  if (!haystack) return false;
  return phrases.some((phrase) => haystack.includes(normalize(phrase)));
}

export function assistantClaimedHuman(text: string): boolean {
  const value = normalize(text);
  const patterns = [
    /\bi am (?:a )?(?:real |live )?(?:human|person)\b/,
    /\bi'm (?:a )?(?:real |live )?(?:human|person)\b/,
    /\bi am a (?:live|real) agent\b/,
    /\bi'm a (?:live|real) agent\b/,
    /\bi am not (?:an |a )?(?:ai|robot|bot|computer|automated|artificial)\b/,
    /\bi'm not (?:an |a )?(?:ai|robot|bot|computer|automated|artificial)\b/,
    /\bthis is not an ai\b/,
    /\bspeaking with a (?:real |live )?person\b/,
    /\bi am human\b/,
  ];
  return patterns.some((pattern) => pattern.test(value));
}

export function assistantSpokeSensitive(text: string): boolean {
  if (/\b(routing|account|eft) number\b/i.test(text) && /\d{4,}/.test(text)) return true;
  if (/\b(date of birth|d\.?o\.?b\.?|born on)\b/i.test(text) && /\d/.test(text)) return true;
  if (/\bvin\b/i.test(text) && /\b[A-HJ-NPR-Z0-9]{11,17}\b/i.test(text)) return true;
  if (/\b\d{1,6}\s+[A-Za-z0-9.'-]+\s+(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|way|court|ct)\b/i.test(text)) {
    return true;
  }
  return false;
}

export function assistantQuotedPrice(text: string): boolean {
  if (/\$\s?\d/.test(text)) return true;
  if (/\b\d+(?:\.\d+)?\s+dollars?\b/i.test(text)) return true;
  if (/\b(?:your|the) (?:premium|rate|price|quote) (?:is|would be|will be|comes to)\b/i.test(text)) {
    return true;
  }
  return false;
}
