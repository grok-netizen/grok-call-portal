// The voice session on each call's media stream, so a hang-up from the portal or the API silences it
// at once instead of when Twilio closes the stream. A whisper leg is never here: it is not the call.

type EndSession = (reason: string) => void;

const sessions = new Map<string, EndSession>();

export function registerLiveSession(callId: string, end: EndSession): void {
  sessions.set(callId, end);
}

/** Only the stream that registered removes its session, so a later stream on the same call keeps its own. */
export function unregisterLiveSession(callId: string, end: EndSession): void {
  if (sessions.get(callId) === end) sessions.delete(callId);
}

export function endLiveSession(callId: string, reason: string): void {
  const end = sessions.get(callId);
  if (!end) return;
  sessions.delete(callId);
  end(reason);
}
