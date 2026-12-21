export interface LatencySpread {
  p50: number;
  p90: number;
}

export interface LatencySummary {
  /** Caller turns that got an audible reply. */
  turns: number;
  /** Caller speech_stopped to the first reply audio from xAI. */
  audioMs: LatencySpread | null;
  /** Caller speech_stopped to the first reply audio sent to Twilio. */
  twilioMs: LatencySpread | null;
  bargeIns: number;
  /** Caller speech_started to the Twilio clear that stopped the assistant. */
  bargeClearMs: LatencySpread | null;
}

/** Nearest-rank percentiles. Null with no samples. */
function spread(samples: number[]): LatencySpread | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];
  return { p50: at(0.5), p90: at(0.9) };
}

function field(detail: string | null, name: string): number | null {
  const match = (detail ?? "").match(new RegExp(`(?:^|\\s)${name}=(\\d+)(?:\\s|$)`));
  return match ? Number(match[1]) : null;
}

/** p50 and p90 from the turn_latency and barge_latency call events. */
export function latencySummary(events: { type: string; detail: string | null }[]): LatencySummary {
  const audio: number[] = [];
  const twilio: number[] = [];
  const clear: number[] = [];
  let turns = 0;
  for (const event of events) {
    if (event.type === "turn_latency") {
      turns += 1;
      const audioMs = field(event.detail, "audioMs");
      const twilioMs = field(event.detail, "twilioMs");
      if (audioMs != null) audio.push(audioMs);
      if (twilioMs != null) twilio.push(twilioMs);
    } else if (event.type === "barge_latency") {
      const clearMs = field(event.detail, "clearMs");
      if (clearMs != null) clear.push(clearMs);
    }
  }
  return {
    turns,
    audioMs: spread(audio),
    twilioMs: spread(twilio),
    bargeIns: clear.length,
    bargeClearMs: spread(clear),
  };
}
