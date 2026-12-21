import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const PORTAL_COOKIE = "portal_session";
export const PORTAL_SESSION_MS = 12 * 60 * 60 * 1000;

export function secretMatch(got: string, expected: string): boolean {
  if (!expected) return false;
  const left = createHash("sha256").update(got).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

export function sessionToken(id: string, secret: string): string {
  const sig = createHmac("sha256", secret).update(id).digest("base64url");
  return `${id}.${sig}`;
}

export function sessionIdFromToken(token: string, secret: string): string | null {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const id = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac("sha256", secret).update(id).digest("base64url");
  const left = Buffer.from(sig);
  const right = Buffer.from(expected);
  if (left.length === 0 || left.length !== right.length) return null;
  if (!timingSafeEqual(left, right)) return null;
  return id;
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq) === name) return trimmed.slice(eq + 1);
  }
  return null;
}

export function portalCookie(token: string, secure: boolean, maxAge = PORTAL_SESSION_MS / 1000): string {
  const bits = [
    `${PORTAL_COOKIE}=${token}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/portal",
    `Max-Age=${maxAge}`,
  ];
  if (secure) bits.push("Secure");
  return bits.join("; ");
}

export function cookieIsSecure(host: string | undefined): boolean {
  const name = (host ?? "").split(":")[0]?.toLowerCase() ?? "";
  return name !== "localhost" && name !== "127.0.0.1" && name !== "::1";
}

interface SessionRow {
  id: string;
  expiresAt: number;
  csrf: string;
}

export function sameOrigin(origin: string | undefined, publicBaseUrl: string): boolean {
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(publicBaseUrl).origin;
  } catch {
    return false;
  }
}

export function csrfMatch(got: string, expected: string): boolean {
  if (!got || !expected || got.length !== expected.length) return false;
  const left = Buffer.from(got);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function createSessionStore(secret: string, now: () => number = Date.now) {
  const rows = new Map<string, SessionRow>();

  function prune(id: string): SessionRow | null {
    const row = rows.get(id);
    if (!row) return null;
    if (row.expiresAt <= now()) {
      rows.delete(id);
      return null;
    }
    return row;
  }

  return {
    issue(secure: boolean): { id: string; cookie: string; csrf: string } {
      const id = randomBytes(32).toString("base64url");
      const csrf = randomBytes(32).toString("base64url");
      rows.set(id, { id, expiresAt: now() + PORTAL_SESSION_MS, csrf });
      return { id, cookie: portalCookie(sessionToken(id, secret), secure), csrf };
    },
    read(cookieHeader: string | undefined): SessionRow | null {
      const token = readCookie(cookieHeader, PORTAL_COOKIE);
      if (!token) return null;
      const id = sessionIdFromToken(token, secret);
      if (!id) return null;
      return prune(id);
    },
    revoke(cookieHeader: string | undefined): void {
      const token = readCookie(cookieHeader, PORTAL_COOKIE);
      if (!token) return;
      const id = sessionIdFromToken(token, secret);
      if (id) rows.delete(id);
    },
    clearCookie(secure: boolean): string {
      return portalCookie("", secure, 0);
    },
    sweep(): void {
      for (const [id, row] of rows) {
        if (row.expiresAt <= now()) rows.delete(id);
      }
    },
    size(): number {
      return rows.size;
    },
  };
}

export type SessionStore = ReturnType<typeof createSessionStore>;

export function createRateLimit(max: number, windowMs: number, now: () => number = Date.now) {
  const hits = new Map<string, number[]>();
  function prune(key: string): number[] {
    const kept = (hits.get(key) ?? []).filter((stamp) => now() - stamp < windowMs);
    if (kept.length === 0) hits.delete(key);
    else hits.set(key, kept);
    return kept;
  }
  return {
    blocked(key: string): boolean {
      return prune(key).length >= max;
    },
    hit(key: string): void {
      const kept = prune(key);
      kept.push(now());
      hits.set(key, kept);
    },
    sweep(): void {
      for (const key of [...hits.keys()]) prune(key);
    },
    size(): number {
      return hits.size;
    },
  };
}

export type RateLimit = ReturnType<typeof createRateLimit>;
