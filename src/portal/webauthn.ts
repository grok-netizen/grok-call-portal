import type {
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";

export const PORTAL_RP_NAME = "Grok Call Portal";
export const PORTAL_USER_NAME = "owner";
export const PORTAL_DISPLAY_NAME = "Owner";
export const PORTAL_USER_ID = Uint8Array.from(Buffer.from("grok-call-portal-owner"));
const CHALLENGE_MS = 5 * 60 * 1000;

export function relyingParty(origin: string, rpID: string): { rpID: string; origin: string } {
  return { rpID, origin };
}

const MAX_CHALLENGES = 100;

export function createChallengeStore(now: () => number = Date.now) {
  const rows = new Map<string, { kind: "register" | "login"; expires: number }>();
  return {
    put(kind: "register" | "login", challenge: string): void {
      if (!rows.has(challenge)) {
        while (rows.size >= MAX_CHALLENGES) {
          const oldest = rows.keys().next().value;
          if (oldest === undefined) break;
          rows.delete(oldest);
        }
      }
      rows.set(challenge, { kind, expires: now() + CHALLENGE_MS });
    },
    take(kind: "register" | "login", challenge: string): boolean {
      const row = rows.get(challenge);
      rows.delete(challenge);
      if (!row || row.kind !== kind || row.expires <= now()) return false;
      return true;
    },
    sweep(): void {
      for (const [key, row] of rows) {
        if (row.expires <= now()) rows.delete(key);
      }
    },
    size(): number {
      return rows.size;
    },
  };
}

export type ChallengeStore = ReturnType<typeof createChallengeStore>;

export function challengeFromClientData(clientDataJSON: string): string | null {
  try {
    const json = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as { challenge?: unknown };
    return typeof json.challenge === "string" && json.challenge.length > 0 ? json.challenge : null;
  } catch {
    return null;
  }
}

export function clientDataFromBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const response = (body as { response?: { clientDataJSON?: unknown } }).response;
  return response && typeof response.clientDataJSON === "string" ? response.clientDataJSON : null;
}

export function asRegistration(body: unknown): RegistrationResponseJSON | null {
  if (!clientDataFromBody(body)) return null;
  return body as RegistrationResponseJSON;
}

export function asAuthentication(body: unknown): AuthenticationResponseJSON | null {
  if (!body || typeof body !== "object") return null;
  const id = (body as { id?: unknown }).id;
  if (typeof id !== "string" || !id) return null;
  if (!clientDataFromBody(body)) return null;
  return body as AuthenticationResponseJSON;
}

export function parseTransports(raw: string | null): AuthenticatorTransportFuture[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    return parsed.filter((item): item is AuthenticatorTransportFuture => typeof item === "string");
  } catch {
    return undefined;
  }
}
