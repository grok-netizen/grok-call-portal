import { parseE164 } from "../compliance/phone.js";
import { maskPhone, maskPhonesIn, type Logger } from "../logger.js";

export interface CallerIdChoice {
  from: string;
  source: "verified" | "fallback";
  fallbackFrom: string | null;
}

/** The number a call showed: TWILIO_FROM_NUMBER, its fallback, or a from_number Twilio confirmed for that call. */
export type CallerIdSource = "verified" | "fallback" | "verified_override";

export type CallerIdError = { ok: false; message: string };

export function selectCallerId(input: {
  verified: string;
  fallback: string;
  requireVerified: boolean;
}): { ok: true; choice: CallerIdChoice } | CallerIdError {
  const verified = input.verified.trim();
  const fallback = input.fallback.trim();
  if (input.requireVerified && !verified) {
    return {
      ok: false,
      message: "REQUIRE_VERIFIED_CALLER_ID is on, and TWILIO_FROM_NUMBER is empty.",
    };
  }
  const primary = verified || fallback;
  if (!primary) {
    return { ok: false, message: "No caller ID is configured." };
  }
  const parsed = parseE164(primary);
  if (!parsed.ok) return { ok: false, message: `Caller ID ${parsed.message}` };
  let fallbackFrom: string | null = null;
  if (fallback && fallback !== parsed.phone) {
    const parsedFallback = parseE164(fallback);
    if (!parsedFallback.ok) return { ok: false, message: `Fallback caller ID ${parsedFallback.message}` };
    fallbackFrom = parsedFallback.phone;
  }
  return {
    ok: true,
    choice: {
      from: parsed.phone,
      source: verified ? "verified" : "fallback",
      fallbackFrom: verified ? fallbackFrom : null,
    },
  };
}

export function isUnverifiedCallerIdError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === 21210 || code === "21210";
}

/** Where Twilio lists a number on this account: a number it owns, or a verified outgoing caller ID. */
export type CallerIdListing = "incoming_number" | "verified_caller_id";

export type CallerIdRefusal = "CALLER_ID_INVALID" | "CALLER_ID_NOT_ALLOWED" | "CALLER_ID_NOT_VERIFIED";

export type CallerIdOverride =
  | { kind: "default" }
  | { kind: "override"; phone: string; listedAs: CallerIdListing }
  | { kind: "refused"; code: CallerIdRefusal; message: string };

/** E.164 from the usual ways a number is written: +1 832-555-0123, (832) 555-0123, 832.555.0123. Null if it is not one. */
export function normalizeCallerId(input: string): string | null {
  const compact = input.trim().replace(/[\s().\p{Pd}]/gu, "");
  if (compact.startsWith("+")) {
    const parsed = parseE164(compact);
    if (!parsed.ok) return null;
    // A +1 number is always followed by exactly 10 digits.
    return parsed.phone.startsWith("+1") && parsed.phone.length !== 12 ? null : parsed.phone;
  }
  if (/^[2-9]\d{9}$/.test(compact)) return `+1${compact}`;
  if (/^1[2-9]\d{9}$/.test(compact)) return `+${compact}`;
  return null;
}

/** False for a missing or blank from_number, which keeps the normal caller ID path without a lookup. */
export function wantsCallerIdOverride(raw: unknown): boolean {
  return !(raw === undefined || raw === null || (typeof raw === "string" && !raw.trim()));
}

/**
 * from_number on one call. Missing, blank, or TWILIO_FROM_NUMBER however it is written keeps the normal
 * caller ID path. Anything else must be in ALLOWED_CALLER_IDS, and Twilio must list it on this account.
 */
export async function resolveCallerIdOverride(
  raw: unknown,
  policy: {
    defaultFrom: string;
    allowed: readonly string[];
    lookup: (phone: string) => Promise<CallerIdListing | null>;
    log: Logger;
  },
): Promise<CallerIdOverride> {
  if (!wantsCallerIdOverride(raw)) return { kind: "default" };
  const phone = typeof raw === "string" ? normalizeCallerId(raw) : null;
  if (!phone) {
    return {
      kind: "refused",
      code: "CALLER_ID_INVALID",
      message: "from_number is not a phone number. Use E.164, like +17135551212, or a 10-digit US number. The call was not placed.",
    };
  }
  const defaultFrom = parseE164(policy.defaultFrom);
  if (defaultFrom.ok && defaultFrom.phone === phone) return { kind: "default" };
  const masked = maskPhone(phone);
  if (!policy.allowed.includes(phone)) {
    return {
      kind: "refused",
      code: "CALLER_ID_NOT_ALLOWED",
      message: `from_number ${masked} is not in ALLOWED_CALLER_IDS. The call was not placed.`,
    };
  }
  let listedAs: CallerIdListing | null;
  try {
    listedAs = await policy.lookup(phone);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    policy.log.warn("caller ID override lookup failed", { from: masked, message: maskPhonesIn(detail) });
    return {
      kind: "refused",
      code: "CALLER_ID_NOT_VERIFIED",
      message: `Twilio could not be asked whether from_number ${masked} is one of this account's numbers or verified caller IDs. The call was not placed.`,
    };
  }
  if (!listedAs) {
    policy.log.warn("caller ID override is not on the Twilio account", { from: masked });
    return {
      kind: "refused",
      code: "CALLER_ID_NOT_VERIFIED",
      message: `Twilio does not list from_number ${masked} as one of this account's numbers or verified caller IDs. The call was not placed.`,
    };
  }
  return { kind: "override", phone, listedAs };
}

/**
 * The error stored when Twilio does not place an override call, with Twilio's own reason and any number
 * in it masked. The reason may have nothing to do with the caller ID, such as a bad To number.
 */
export function callerIdOverrideFailed(phone: string, error: unknown): string {
  const message = error instanceof Error ? error.message : "Twilio rejected the call.";
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  const reason = code !== undefined && !message.includes(String(code)) ? `Twilio ${String(code)}: ${message}` : message;
  const sentence = /[.!?]$/.test(reason.trim()) ? reason.trim() : `${reason.trim()}.`;
  return `Twilio did not place the call from caller ID override ${maskPhone(phone)}. ${maskPhonesIn(sentence)} It was not retried from another number.`;
}

// Twilio's word that a number is on the account is reused for 10 minutes. A number it does not
// list is asked about again after a minute, so one verified just now works soon after.
const LISTED_FOR_MS = 10 * 60 * 1000;
const UNLISTED_FOR_MS = 60 * 1000;

/**
 * Reuses Twilio's answer per number, and shares one request between lookups that overlap.
 * A lookup that throws is not kept, so the next call asks again.
 */
export function cachedCallerIdLookup(
  lookup: (phone: string) => Promise<CallerIdListing | null>,
  now: () => Date,
): (phone: string) => Promise<CallerIdListing | null> {
  const answers = new Map<string, { listedAs: Promise<CallerIdListing | null>; until: number }>();
  return (phone) => {
    const kept = answers.get(phone);
    if (kept && now().getTime() < kept.until) return kept.listedAs;
    const entry = { listedAs: lookup(phone), until: Number.POSITIVE_INFINITY };
    answers.set(phone, entry);
    entry.listedAs.then(
      (listedAs) => {
        entry.until = now().getTime() + (listedAs ? LISTED_FOR_MS : UNLISTED_FOR_MS);
      },
      () => {
        if (answers.get(phone) === entry) answers.delete(phone);
      },
    );
    return entry.listedAs;
  };
}

interface AccountNumberList {
  list(params: { phoneNumber: string; limit: number }): Promise<{ phoneNumber: string }[]>;
}

/** The two Twilio lists a From number may come from: IncomingPhoneNumbers and OutgoingCallerIds. */
export interface AccountCallerIds {
  incomingPhoneNumbers: AccountNumberList;
  outgoingCallerIds: AccountNumberList;
}

/** Asks Twilio whether this account owns the number, then whether it is a verified caller ID. */
export async function findAccountCallerId(client: AccountCallerIds, phone: string): Promise<CallerIdListing | null> {
  const owned = await client.incomingPhoneNumbers.list({ phoneNumber: phone, limit: 20 });
  if (owned.some((entry) => entry.phoneNumber === phone)) return "incoming_number";
  const verified = await client.outgoingCallerIds.list({ phoneNumber: phone, limit: 20 });
  if (verified.some((entry) => entry.phoneNumber === phone)) return "verified_caller_id";
  return null;
}
