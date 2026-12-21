export interface ConsentInput {
  granted?: unknown;
  timestamp?: unknown;
  source?: unknown;
  text?: unknown;
}

export interface ConsentRecord {
  timestamp: string;
  source: string;
  text: string | null;
}

export type ConsentResult =
  | { ok: true; record: ConsentRecord }
  | { ok: false; code: "CONSENT_REQUIRED"; message: string };

const SKEW_MS = 5 * 60 * 1000;

export function validateConsent(input: ConsentInput | undefined, now: Date): ConsentResult {
  if (!input || typeof input !== "object") {
    return {
      ok: false,
      code: "CONSENT_REQUIRED",
      message: "A prior express written consent record is required before this number can be dialed.",
    };
  }
  if (input.granted !== true) {
    return {
      ok: false,
      code: "CONSENT_REQUIRED",
      message: "Consent must include granted: true. This dialer will not call a lead who has not agreed.",
    };
  }
  if (typeof input.timestamp !== "string" || !input.timestamp.trim()) {
    return {
      ok: false,
      code: "CONSENT_REQUIRED",
      message: "Consent timestamp is required.",
    };
  }
  const parsed = new Date(input.timestamp);
  if (Number.isNaN(parsed.getTime())) {
    return {
      ok: false,
      code: "CONSENT_REQUIRED",
      message: "Consent timestamp must be a real date, such as 2026-10-18T15:04:00Z.",
    };
  }
  if (parsed.getTime() > now.getTime() + SKEW_MS) {
    return {
      ok: false,
      code: "CONSENT_REQUIRED",
      message: "Consent timestamp is in the future. It has to be when the person actually opted in.",
    };
  }
  if (typeof input.source !== "string" || input.source.trim().length < 3) {
    return {
      ok: false,
      code: "CONSENT_REQUIRED",
      message: "Consent source is required, such as the web form name or URL where they opted in.",
    };
  }
  let text: string | null = null;
  if (input.text !== undefined && input.text !== null) {
    if (typeof input.text !== "string" || !input.text.trim()) {
      return {
        ok: false,
        code: "CONSENT_REQUIRED",
        message: "Consent text, when provided, must be the non-empty language the person agreed to.",
      };
    }
    text = input.text.trim().slice(0, 4000);
  }
  return {
    ok: true,
    record: {
      timestamp: parsed.toISOString(),
      source: input.source.trim().slice(0, 300),
      text,
    },
  };
}
