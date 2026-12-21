import twilio from "twilio";

export function twilioSignatureValid(input: {
  authToken: string;
  signature: string | undefined;
  url: string;
  params: Record<string, unknown>;
}): boolean {
  if (!input.authToken || !input.signature) return false;
  const flat: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.params)) {
    if (value === undefined || value === null) continue;
    flat[key] = typeof value === "string" ? value : String(value);
  }
  return twilio.validateRequest(input.authToken, input.signature, input.url, flat);
}
