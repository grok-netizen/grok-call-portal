import { DateTime } from "luxon";
import type { CallingWindows, WeekdayKey } from "../config.js";

const DAY_KEYS: WeekdayKey[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

export interface HoursDecision {
  ok: boolean;
  code?: "CALLING_HOURS" | "INVALID_TIMEZONE";
  message: string;
  localTime: string | null;
  window: [string, string] | null;
}

function minutes(hhmm: string): number {
  const [hour, minute] = hhmm.split(":").map((part) => Number(part));
  return hour * 60 + minute;
}

export function checkCallingHours(
  now: Date,
  timezone: string,
  windows: CallingWindows,
): HoursDecision {
  const local = DateTime.fromJSDate(now, { zone: timezone });
  if (!local.isValid) {
    return {
      ok: false,
      code: "INVALID_TIMEZONE",
      message: `Timezone "${timezone}" is not a real IANA zone. Use America/Chicago for most of Texas, or America/Denver for El Paso.`,
      localTime: null,
      window: null,
    };
  }
  const key = DAY_KEYS[local.weekday - 1];
  const window = windows[key];
  const nowMinutes = local.hour * 60 + local.minute;
  const start = minutes(window[0]);
  const end = minutes(window[1]);
  const localTime = local.toFormat("cccc h:mm a");
  if (nowMinutes < start || nowMinutes >= end) {
    return {
      ok: false,
      code: "CALLING_HOURS",
      message: `Local time in ${timezone} is ${localTime}, outside the allowed window of ${window[0]}–${window[1]}.`,
      localTime,
      window,
    };
  }
  return {
    ok: true,
    message: `Within calling hours (${localTime} ${timezone}).`,
    localTime,
    window,
  };
}
