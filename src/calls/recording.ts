export const DEFAULT_RECORDING_NOTICE = "This call may be recorded.";
export const RECORDING_LINK_TTL_MS = 15 * 60 * 1000;

const RECORDING_STATUSES = new Set(["in-progress", "completed", "absent"]);

export function isRecordingSid(value: string): boolean {
  return /^RE[0-9a-f]{32}$/i.test(value);
}

export function recordingStatus(value: string | undefined): "in-progress" | "completed" | "absent" | null {
  const status = (value ?? "").trim().toLowerCase();
  return RECORDING_STATUSES.has(status) ? (status as "in-progress" | "completed" | "absent") : null;
}

export function canonicalRecordingUrl(accountSid: string, recordingSid: string): string | null {
  if (!accountSid || !isRecordingSid(recordingSid)) return null;
  return `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings/${recordingSid}`;
}

const RECORDING_NOTICE_PATTERNS = [
  /\bthis call may be recorded\b[.!]*/gi,
  /\bthis call might be recorded\b[.!]*/gi,
  /\bthis call (?:is|will be) (?:being )?recorded\b[.!]*/gi,
  /\b(?:this )?calls? may be recorded\b[.!]*/gi,
  /\bwe may record this call\b[.!]*/gi,
  /\bthis conversation may be recorded\b[.!]*/gi,
];

export function stripRecordingNotice(line: string, configuredNotice?: string): string {
  let text = line.replace(/\s+/g, " ").trim();
  const extra = configuredNotice?.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (extra && extra.length >= 8) {
    const escaped = extra.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(escaped, "ig"), " ");
  }
  for (const pattern of RECORDING_NOTICE_PATTERNS) text = text.replace(pattern, " ");
  return text.replace(/\s+/g, " ").replace(/\s+([,.;!?])/g, "$1").trim();
}

export interface RecordingMedia {
  contentType: string;
  bytes: Uint8Array;
}

export async function fetchTwilioRecording(input: {
  accountSid: string;
  authToken: string;
  recordingSid: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; media: RecordingMedia } | { ok: false; status: number }> {
  if (!input.accountSid || !input.authToken || !isRecordingSid(input.recordingSid)) {
    return { ok: false, status: 503 };
  }
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(input.accountSid)}/Recordings/${encodeURIComponent(input.recordingSid)}.mp3`;
  const authorization = `Basic ${Buffer.from(`${input.accountSid}:${input.authToken}`).toString("base64")}`;
  const fetchImpl = input.fetchImpl ?? fetch;
  const response = await fetchImpl(url, {
    headers: { Authorization: authorization },
    redirect: "follow",
  });
  if (!response.ok) return { ok: false, status: response.status };
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { ok: true, media: { contentType: "audio/mpeg", bytes } };
}
