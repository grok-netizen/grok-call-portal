export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function hangupTwiml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`;
}

export function streamTwiml(input: { url: string; callId: string; token: string; resume?: string }): string {
  const resume = input.resume
    ? `<Parameter name="resume" value="${xmlEscape(input.resume)}"/>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${xmlEscape(input.url)}"><Parameter name="callId" value="${xmlEscape(input.callId)}"/><Parameter name="token" value="${xmlEscape(input.token)}"/>${resume}</Stream></Connect></Response>`;
}

/** The resume parameter of the stream that follows `<Play digits>`. It goes back to the session that sent the keys. */
export const KEYS_RESUME = "keys";

/**
 * DTMF_OUT_OF_BAND_ENABLED: Twilio plays the keys as real digits after a half-second pause, then streams the call
 * back to the session that sent them.
 */
export function keysTwiml(input: { digits: string; url: string; callId: string; token: string }): string {
  const digits = input.digits.startsWith("w") ? input.digits : `w${input.digits}`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Play digits="${xmlEscape(digits)}"/><Connect><Stream url="${xmlEscape(input.url)}"><Parameter name="callId" value="${xmlEscape(input.callId)}"/><Parameter name="token" value="${xmlEscape(input.token)}"/><Parameter name="resume" value="${KEYS_RESUME}"/></Stream></Connect></Response>`;
}
