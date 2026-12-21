const E164 = /^\+[1-9]\d{7,14}$/;

export function parseE164(input: string): { ok: true; phone: string } | { ok: false; message: string } {
  const trimmed = input.trim().replace(/[\s()-]/g, "");
  if (!E164.test(trimmed)) {
    return {
      ok: false,
      message: "Phone must be E.164: a plus sign and 8 to 15 digits, like +17135551212.",
    };
  }
  return { ok: true, phone: trimmed };
}
