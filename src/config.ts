import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { parseE164 } from "./compliance/phone.js";

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "expected HH:MM");
const dayWindow = z.tuple([hhmm, hhmm]).refine(([start, end]) => start < end, {
  message: "calling window start must be before end",
});
const optionalDayWindow = z
  .tuple([hhmm, hhmm])
  .refine(([start, end]) => start < end, { message: "window start must be before end" })
  .nullable();

/** The assistant's name on personal calls, on every voice. PERSONAL_PERSONA_NAME overrides it. */
export const DEFAULT_PERSONAL_PERSONA_NAME = "Alex";
// One to three name-shaped words, such as Bob, Jean-Luc O'Neil, or Dr. Bob. Not a sentence.
const PERSONA_NAME_PATTERN = /^(?=.{1,40}$)\p{L}[\p{L}\p{M}'’-]*\.?(?: \p{L}[\p{L}\p{M}'’-]*\.?){0,2}$/u;

const PERSONAL_DAY = ["08:00", "21:00"] as [string, string];
const DEFAULT_PERSONAL = {
  onBehalfOf: "Owner",
  defaultVoice: "eve",
  timezoneDefault: "America/Chicago",
  maxCallSeconds: 480,
  windows: {
    mon: PERSONAL_DAY,
    tue: PERSONAL_DAY,
    wed: PERSONAL_DAY,
    thu: PERSONAL_DAY,
    fri: PERSONAL_DAY,
    sat: PERSONAL_DAY,
    sun: PERSONAL_DAY,
  },
};

const DEFAULT_TRANSFER = {
  timezone: "America/Chicago",
  timeoutSeconds: 20,
  announcement: "Great, let me connect you now, one moment.",
  fallbackMessage: "They are not available right now. I can take a message for a callback.",
  hours: {
    mon: ["09:00", "18:00"] as [string, string],
    tue: ["09:00", "18:00"] as [string, string],
    wed: ["09:00", "18:00"] as [string, string],
    thu: ["09:00", "18:00"] as [string, string],
    fri: ["09:00", "18:00"] as [string, string],
    sat: null,
    sun: null,
  },
};

export const agentConfigSchema = z
  .object({
    agencyName: z.string().min(1),
    voice: z.string().min(1),
    model: z.string().min(1),
    reasoningEffort: z.enum(["none", "high"]).default("none"),
    disclosure: z.string().min(20),
    goodbyeOptOut: z.string().min(10),
    instructions: z.string().min(80),
    callingHours: z.object({
      timezoneDefault: z.string().min(1),
      windows: z.object({
        mon: dayWindow,
        tue: dayWindow,
        wed: dayWindow,
        thu: dayWindow,
        fri: dayWindow,
        sat: dayWindow,
        sun: dayWindow,
      }),
    }),
    amd: z.object({
      leaveVoicemail: z.boolean(),
      unknownPolicy: z.enum(["hangup", "connect"]),
      voicemailMessage: z.string().min(1),
    }),
    optOutPhrases: z.array(z.string().min(3)).min(1),
    maxCallSeconds: z.number().int().min(30).max(3600),
    ringTimeoutSeconds: z.number().int().min(10).max(60),
    maxCallsPerHour: z.number().int().min(1).max(1000),
    maxConcurrentCalls: z.number().int().min(1).max(50),
    keyterms: z.array(z.string().min(1).max(50)).max(100),
    replace: z.record(z.string()).default({}),
    transfer: z
      .object({
        timezone: z.string().min(1).default(DEFAULT_TRANSFER.timezone),
        timeoutSeconds: z.number().int().min(5).max(60).default(DEFAULT_TRANSFER.timeoutSeconds),
        announcement: z.string().min(8).default(DEFAULT_TRANSFER.announcement),
        fallbackMessage: z.string().min(8).default(DEFAULT_TRANSFER.fallbackMessage),
        hours: z.object({
          mon: optionalDayWindow,
          tue: optionalDayWindow,
          wed: optionalDayWindow,
          thu: optionalDayWindow,
          fri: optionalDayWindow,
          sat: optionalDayWindow,
          sun: optionalDayWindow,
        }),
      })
      .default(DEFAULT_TRANSFER),
    personal: z
      .object({
        onBehalfOf: z.string().min(1).max(80).default(DEFAULT_PERSONAL.onBehalfOf),
        defaultVoice: z.string().min(1).max(32).default(DEFAULT_PERSONAL.defaultVoice),
        timezoneDefault: z.string().min(1).default(DEFAULT_PERSONAL.timezoneDefault),
        maxCallSeconds: z.number().int().min(30).max(3600).default(DEFAULT_PERSONAL.maxCallSeconds),
        windows: z.object({
          mon: dayWindow,
          tue: dayWindow,
          wed: dayWindow,
          thu: dayWindow,
          fri: dayWindow,
          sat: dayWindow,
          sun: dayWindow,
        }),
      })
      .default(DEFAULT_PERSONAL),
  })
  .superRefine((value, ctx) => {
    if (!value.disclosure.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["disclosure"],
        message: "Disclosure must not be empty.",
      });
    }
    if (!/ai/i.test(value.instructions) || !/never claim to be human/i.test(value.instructions)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["instructions"],
        message: "Instructions must say the caller is an AI and must never claim to be human.",
      });
    }
  });

export type AgentConfig = z.infer<typeof agentConfigSchema> & {
  /** BOB_STYLE_V2_ENABLED: said last in a live prompt, but for the personality block. Missing keeps today's prompt. */
  styleBlock?: string;
  /** BOB_PERSONALITY_MIRROR_ENABLED on a personal call: said last in its live prompt. Missing keeps today's prompt. */
  personalityBlock?: string;
  /** BOB_ATTITUDE_ENABLED on a personal call: said after even the personality block. Missing keeps today's prompt. */
  attitudeBlock?: string;
  /** BOB_HUMAN_ENABLED on a live call: said last of all, after the attitude block. Missing keeps today's prompt. */
  humanBlock?: string;
  /** BOB_HUMAN_ENABLED on a live call (follow-up 9d): the prompt drops the old-model workaround lines. */
  promptTrim?: boolean;
};
export type CallingWindows = AgentConfig["callingHours"]["windows"];
export type WeekdayKey = keyof CallingWindows;

const boolish = z
  .enum(["true", "false"])
  .optional()
  .transform((value) => (value === undefined ? undefined : value === "true"));

/** Blank is unset. Anything else must be a plain decimal number inside the range. */
function envNumber(min: number, max: number, integer: boolean) {
  const shape = integer ? /^\d+$/ : /^(?:\d+(?:\.\d+)?|\.\d+)$/;
  const message = `must be ${integer ? "a whole number" : "a number"} from ${min} to ${max}`;
  return z
    .string()
    .optional()
    .transform((value, ctx) => {
      const text = value?.trim() ?? "";
      if (!text) return undefined;
      const parsed = Number(text);
      if (!shape.test(text) || !(parsed >= min && parsed <= max)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
        return z.NEVER;
      }
      return parsed;
    });
}

/** xAI documents turn_detection.threshold as 0.1 to 0.9, default 0.85. */
export const XAI_VAD_THRESHOLD_DEFAULT = 0.85;
/** xAI documents turn_detection.prefix_padding_ms as 0 to 10000, default 333. */
export const XAI_VAD_PREFIX_MS_DEFAULT = 333;
/** How long caller speech may overlap the assistant before it stops talking. */
export const BARGE_MIN_MS_DEFAULT = 600;
/** FIRST_TURN_FIX_ENABLED: turn detection's threshold until the callee's first words are in (call bc45e743). */
export const FIRST_TURN_VAD_THRESHOLD_DEFAULT = 0.6;

/** FIRST_TURN_FIX_ENABLED settings. */
export interface FirstTurnFix {
  /** Live turn detection uses this until a caller turn with words is final. */
  vadThreshold: number;
}

/** Null keeps today's first turn. */
export function firstTurnFixConfig(env: AppEnv): FirstTurnFix | null {
  if (!env.FIRST_TURN_FIX_ENABLED) return null;
  return { vadThreshold: env.FIRST_TURN_VAD_THRESHOLD ?? FIRST_TURN_VAD_THRESHOLD_DEFAULT };
}

type SwitchEnv = Pick<
  AppEnv,
  "BOB_STYLE_V2_ENABLED" | "DTMF_OUT_OF_BAND_ENABLED" | "PHONE_TREE_HOLD_FIX_ENABLED" | "FIRST_TURN_FIX_ENABLED"
>;

/** One startup line for the call-behaviour switches, such as "switches BOB_STYLE_V2=on ... FIRST_TURN_FIX=off". */
export function featureSwitchesLine(env: SwitchEnv): string {
  const state = (on: boolean) => (on ? "on" : "off");
  return [
    "switches",
    `BOB_STYLE_V2=${state(env.BOB_STYLE_V2_ENABLED)}`,
    `DTMF_OUT_OF_BAND=${state(env.DTMF_OUT_OF_BAND_ENABLED)}`,
    `PHONE_TREE_HOLD_FIX=${state(env.PHONE_TREE_HOLD_FIX_ENABLED)}`,
    `FIRST_TURN_FIX=${state(env.FIRST_TURN_FIX_ENABLED)}`,
  ].join(" ");
}

/** The startup line for GOODBYE_GUARD_V2_ENABLED, which builds on NO_HANGUP_MIDSPEECH_ENABLED and is off without it. */
export function goodbyeGuardLine(env: Pick<AppEnv, "GOODBYE_GUARD_V2_ENABLED" | "NO_HANGUP_MIDSPEECH_ENABLED">): string {
  if (!env.GOODBYE_GUARD_V2_ENABLED) return "goodbye guard v2 off";
  return env.NO_HANGUP_MIDSPEECH_ENABLED ? "goodbye guard v2 on" : "goodbye guard v2 off: it needs NO_HANGUP_MIDSPEECH_ENABLED=true";
}

/**
 * One startup line for the 2026-11-01 fixes, part 2, such as "bob fixes 2 AMD_PERSONAL_FIX=on GOAL_COMPLETION=off
 * ATTITUDE_JOKE_PIVOT=off BOB_AMBIENCE=on(-45 dBFS) BOB_AMBIENCE_PRESETS=off". The joke pivot needs BOB_ATTITUDE_ENABLED
 * and the presets need BOB_AMBIENCE_ENABLED, and each says so.
 */
export function bobFixes2Line(
  env: Pick<
    AppEnv,
    | "AMD_PERSONAL_FIX_ENABLED"
    | "GOAL_COMPLETION_ENABLED"
    | "ATTITUDE_JOKE_PIVOT_ENABLED"
    | "BOB_ATTITUDE_ENABLED"
    | "BOB_AMBIENCE_ENABLED"
    | "BOB_AMBIENCE_LEVEL_DB"
    | "BOB_AMBIENCE_PRESETS_ENABLED"
  >,
): string {
  const state = (on: boolean) => (on ? "on" : "off");
  const pivot = !env.ATTITUDE_JOKE_PIVOT_ENABLED ? "off" : env.BOB_ATTITUDE_ENABLED ? "on" : "off(needs BOB_ATTITUDE_ENABLED)";
  const presets = !env.BOB_AMBIENCE_PRESETS_ENABLED ? "off" : env.BOB_AMBIENCE_ENABLED ? "on" : "off(needs BOB_AMBIENCE_ENABLED)";
  return [
    "bob fixes 2",
    `AMD_PERSONAL_FIX=${state(env.AMD_PERSONAL_FIX_ENABLED)}`,
    `GOAL_COMPLETION=${state(env.GOAL_COMPLETION_ENABLED)}`,
    `ATTITUDE_JOKE_PIVOT=${pivot}`,
    `BOB_AMBIENCE=${env.BOB_AMBIENCE_ENABLED ? `on(${env.BOB_AMBIENCE_LEVEL_DB} dBFS)` : "off"}`,
    `BOB_AMBIENCE_PRESETS=${presets}`,
  ].join(" ");
}

/** The startup line for PHONE_TREE_TASK_ANCHOR_ENABLED. */
export function phoneTreeTaskAnchorLine(env: Pick<AppEnv, "PHONE_TREE_TASK_ANCHOR_ENABLED">): string {
  return env.PHONE_TREE_TASK_ANCHOR_ENABLED ? "phone tree task anchor on" : "phone tree task anchor off";
}

/**
 * The startup line for PHONE_TREE_RECORDING_FIX_ENABLED. Its watch for a live call that has not heard Bob is
 * BOB_CALL_FIXES_ENABLED's, and its limit is on MENU_TO_PERSON_FIX_ENABLED's cuts, and each says so when it is off.
 */
export function phoneTreeRecordingFixLine(
  env: Pick<AppEnv, "PHONE_TREE_RECORDING_FIX_ENABLED" | "BOB_CALL_FIXES_ENABLED" | "MENU_TO_PERSON_FIX_ENABLED">,
): string {
  if (!env.PHONE_TREE_RECORDING_FIX_ENABLED) return "phone tree recording fix off";
  const needs = [
    ...(env.BOB_CALL_FIXES_ENABLED ? [] : ["its live watch needs BOB_CALL_FIXES_ENABLED=true"]),
    ...(env.MENU_TO_PERSON_FIX_ENABLED ? [] : ["its cut limit needs MENU_TO_PERSON_FIX_ENABLED=true"]),
  ];
  return needs.length > 0 ? `phone tree recording fix on: ${needs.join(", ")}` : "phone tree recording fix on";
}

/**
 * The startup line for PHONE_TREE_PREFIX_GROWTH_ENABLED. The watch it changes is BOB_CALL_FIXES_ENABLED's, and says so
 * when that is off.
 */
export function phoneTreePrefixGrowthLine(
  env: Pick<AppEnv, "PHONE_TREE_PREFIX_GROWTH_ENABLED" | "BOB_CALL_FIXES_ENABLED">,
): string {
  if (!env.PHONE_TREE_PREFIX_GROWTH_ENABLED) return "phone tree prefix growth off";
  return env.BOB_CALL_FIXES_ENABLED
    ? "phone tree prefix growth on"
    : "phone tree prefix growth on: its watch needs BOB_CALL_FIXES_ENABLED=true";
}

/**
 * One startup line for Bob fixes, part 4, such as "bob fixes 4 PERSONAL_PHONE_TREE_FIX=on PERSONAL_FAST_OPEN=off". The
 * fast open works on the listening stream AMD_PERSONAL_FIX_ENABLED gives a personal person call, and says so.
 */
export function bobFixes4Line(
  env: Pick<AppEnv, "PERSONAL_PHONE_TREE_FIX_ENABLED" | "PERSONAL_FAST_OPEN_ENABLED" | "AMD_PERSONAL_FIX_ENABLED">,
): string {
  const fastOpen = !env.PERSONAL_FAST_OPEN_ENABLED ? "off" : env.AMD_PERSONAL_FIX_ENABLED ? "on" : "off(needs AMD_PERSONAL_FIX_ENABLED)";
  return [
    "bob fixes 4",
    `PERSONAL_PHONE_TREE_FIX=${env.PERSONAL_PHONE_TREE_FIX_ENABLED ? "on" : "off"}`,
    `PERSONAL_FAST_OPEN=${fastOpen}`,
  ].join(" ");
}

/**
 * One startup line for the 2026-11-01 fixes, part 3, such as "bob fixes 3 BOB_GROUNDING_GUARD=off(needs
 * BOB_HUMAN_ENABLED) GOODBYE_LOOP_CAP=off". The grounding guard needs BOB_HUMAN_ENABLED and says so. The goodbye loop cap
 * also comes on with the joke pivot, which says so too.
 */
export function bobFixes3Line(
  env: Pick<
    AppEnv,
    "BOB_GROUNDING_GUARD_ENABLED" | "BOB_HUMAN_ENABLED" | "GOODBYE_LOOP_CAP_ENABLED" | "ATTITUDE_JOKE_PIVOT_ENABLED" | "BOB_ATTITUDE_ENABLED"
  >,
): string {
  const guard = !env.BOB_GROUNDING_GUARD_ENABLED ? "off" : env.BOB_HUMAN_ENABLED ? "on" : "off(needs BOB_HUMAN_ENABLED)";
  const pivot = env.ATTITUDE_JOKE_PIVOT_ENABLED && env.BOB_ATTITUDE_ENABLED;
  const cap = env.GOODBYE_LOOP_CAP_ENABLED ? "on" : pivot ? "on(with ATTITUDE_JOKE_PIVOT)" : "off";
  return ["bob fixes 3", `BOB_GROUNDING_GUARD=${guard}`, `GOODBYE_LOOP_CAP=${cap}`].join(" ");
}

/** The startup line for BOB_SMOOTH_ENABLED, whose reply hold works inside natural turns and says so. */
export function bobSmoothLine(env: Pick<AppEnv, "BOB_SMOOTH_ENABLED" | "NATURAL_TURNS_ENABLED">): string {
  if (!env.BOB_SMOOTH_ENABLED) return "bob smooth off";
  return env.NATURAL_TURNS_ENABLED ? "bob smooth on" : "bob smooth on(turn hold needs NATURAL_TURNS_ENABLED)";
}

/** The parts of the fix that are on for a call. Null on the session when BOB_BARGE_FIX_ENABLED is off. */
export interface BargeFixParts {
  /** BOB_BARGE_FIX_OPENER: a templated first line, rendered while the phone rings. */
  opener: boolean;
  /** BOB_BARGE_FIX_REASONING: no reasoning by default, high only for a turn that needs it. */
  reasoning: boolean;
  /** BOB_BARGE_FIX_HELLO: "Hello?" is a presence check, never a backchannel or a duplicate. */
  hello: boolean;
  /** BOB_BARGE_FIX_GOODBYE: noise after the goodbye never reopens the call. */
  goodbye: boolean;
  /** BOB_BARGE_FIX_GOALS: each part of the goal asked on its own, and a required phrase said. */
  goals: boolean;
  /** BOB_BARGE_FIX_NOREPLAY: after a barge-in, no re-saying the cut line and no "did that come through?". */
  noReplay: boolean;
}

/** BOB_BARGE_FIX_ENABLED's parts, as the switches set them. Null when the main switch is off: then none applies. */
export function bargeFixParts(
  env: Pick<
    AppEnv,
    | "BOB_BARGE_FIX_ENABLED"
    | "BOB_BARGE_FIX_OPENER"
    | "BOB_BARGE_FIX_REASONING"
    | "BOB_BARGE_FIX_HELLO"
    | "BOB_BARGE_FIX_GOODBYE"
    | "BOB_BARGE_FIX_GOALS"
    | "BOB_BARGE_FIX_NOREPLAY"
  >,
): BargeFixParts | null {
  if (!env.BOB_BARGE_FIX_ENABLED) return null;
  return {
    opener: env.BOB_BARGE_FIX_OPENER,
    reasoning: env.BOB_BARGE_FIX_REASONING,
    hello: env.BOB_BARGE_FIX_HELLO,
    goodbye: env.BOB_BARGE_FIX_GOODBYE,
    goals: env.BOB_BARGE_FIX_GOALS,
    noReplay: env.BOB_BARGE_FIX_NOREPLAY,
  };
}

/** The startup line for OWNER_VOICE_OPENER_ENABLED. */
export function ownerVoiceOpenerLine(env: Pick<AppEnv, "OWNER_VOICE_OPENER_ENABLED">): string {
  return env.OWNER_VOICE_OPENER_ENABLED ? "owner voice opener on" : "owner voice opener off";
}

/** The startup line for BOB_BARGE_FIX_ENABLED: "bob barge fix off", or each part's state when it is on. */
export function bobBargeFixLine(env: Parameters<typeof bargeFixParts>[0]): string {
  const parts = bargeFixParts(env);
  if (!parts) return "bob barge fix off";
  const on = (value: boolean) => (value ? "on" : "off");
  return [
    "bob barge fix on",
    `OPENER=${on(parts.opener)}`,
    `REASONING=${on(parts.reasoning)}`,
    `HELLO=${on(parts.hello)}`,
    `GOODBYE=${on(parts.goodbye)}`,
    `GOALS=${on(parts.goals)}`,
    `NOREPLAY=${on(parts.noReplay)}`,
  ].join(" ");
}

export interface NaturalTurns {
  /** silenceDurationMs is null when VAD_SILENCE_MS is unset. xAI documents no default, so the field is left out. */
  vad: { threshold: number; prefixPaddingMs: number; silenceDurationMs: number | null };
  bargeMinMs: number;
}

/** Null keeps today's turn-taking. */
export function naturalTurnsConfig(env: AppEnv): NaturalTurns | null {
  if (!env.NATURAL_TURNS_ENABLED) return null;
  return {
    vad: {
      threshold: env.VAD_THRESHOLD ?? XAI_VAD_THRESHOLD_DEFAULT,
      prefixPaddingMs: env.VAD_PREFIX_MS ?? XAI_VAD_PREFIX_MS_DEFAULT,
      silenceDurationMs: env.VAD_SILENCE_MS ?? null,
    },
    bargeMinMs: env.BARGE_MIN_MS ?? BARGE_MIN_MS_DEFAULT,
  };
}

const SALES_OVERRIDE_ON = new Set(["true", "1", "yes", "on"]);
const SALES_OVERRIDE_OFF = new Set(["false", "0", "no", "off"]);

/** Unset stays on. true/1/yes/on enable it. false/0/no/off disable it. Anything else disables it and warns. */
export function normalizeSalesOverrideEnabled(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  const text = String(value).trim().toLowerCase();
  if (text === "") return true;
  if (SALES_OVERRIDE_ON.has(text)) return true;
  if (SALES_OVERRIDE_OFF.has(text)) return false;
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      level: "warn",
      message: "PERSONAL_SALES_OVERRIDE_ENABLED is unrecognized; personal sales overrides are disabled.",
      value: text.slice(0, 80),
    }),
  );
  return false;
}

export const CALL_HARD_MAX_SECONDS_DEFAULT = 14_400;
// 24 hours, a sane ceiling for one call. Past about 24 days the session's setTimeout would also overflow
// and end every call at once.
const CALL_HARD_MAX_SECONDS_LIMIT = 86_400;

/** Unset uses 14400 (4 hours). A whole number of seconds from 1 to 86400 is used. Anything else uses 14400 and warns. */
export function normalizeCallHardMaxSeconds(value: unknown): number {
  if (value === undefined || value === null) return CALL_HARD_MAX_SECONDS_DEFAULT;
  const text = String(value).trim();
  if (text === "") return CALL_HARD_MAX_SECONDS_DEFAULT;
  const seconds = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (Number.isInteger(seconds) && seconds >= 1 && seconds <= CALL_HARD_MAX_SECONDS_LIMIT) return seconds;
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      level: "warn",
      message: "CALL_HARD_MAX_SECONDS is not a whole number of seconds from 1 to 86400; using 14400.",
      value: text.slice(0, 80),
    }),
  );
  return CALL_HARD_MAX_SECONDS_DEFAULT;
}

/** BOB_AMBIENCE_ENABLED: the room tone's level, in dBFS (RMS against a full-scale 16-bit sample), and its limits. */
export const AMBIENCE_LEVEL_DB_DEFAULT = -45;
export const AMBIENCE_LEVEL_DB_MIN = -60;
export const AMBIENCE_LEVEL_DB_MAX = -30;

/** Unset or blank uses -45. A number is clamped to -60..-30. Anything else uses -45 and warns. */
export function normalizeAmbienceLevelDb(value: unknown): number {
  if (value === undefined || value === null) return AMBIENCE_LEVEL_DB_DEFAULT;
  const text = String(value).trim();
  if (text === "") return AMBIENCE_LEVEL_DB_DEFAULT;
  const level = /^[-+]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text) ? Number(text) : Number.NaN;
  if (Number.isFinite(level)) return Math.min(AMBIENCE_LEVEL_DB_MAX, Math.max(AMBIENCE_LEVEL_DB_MIN, level));
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      level: "warn",
      message: "BOB_AMBIENCE_LEVEL_DB is not a number of dBFS; using -45.",
      value: text.slice(0, 80),
    }),
  );
  return AMBIENCE_LEVEL_DB_DEFAULT;
}

const rawEnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(43123),
  DATA_DIR: z.string().min(1).default("./data"),
  NODE_ENV: z.string().default("development"),
  API_AUTH_TOKEN: z.string().min(8),
  RAILWAY_PUBLIC_DOMAIN: z.string().default(""),
  PUBLIC_BASE_URL: z.string().default(""),
  XAI_API_KEY: z.string().default(""),
  TWILIO_ACCOUNT_SID: z.string().default(""),
  TWILIO_AUTH_TOKEN: z.string().default(""),
  TWILIO_FROM_NUMBER: z.string().default(""),
  TWILIO_FALLBACK_FROM_NUMBER: z.string().default(""),
  // Comma-separated E.164 numbers a single call may show with from_number. Empty allows none.
  ALLOWED_CALLER_IDS: z.string().default(""),
  CALLER_ID_FALLBACK_ON_21210: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  REQUIRE_VERIFIED_CALLER_ID: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  NATIONAL_DNC_MODE: z.enum(["off", "fail_closed", "http"]).default("fail_closed"),
  NATIONAL_DNC_WEBHOOK_URL: z.string().default(""),
  NATIONAL_DNC_WEBHOOK_TOKEN: z.string().default(""),
  // Comma-separated E.164 test numbers whose lead dials skip only the national DNC lookup. Empty skips it for none.
  DNC_TEST_ALLOWLIST: z.string().default(""),
  // Only the exact string "true" turns the calling-hours block on. Unset or any other value leaves it off.
  CALLING_HOURS_ENFORCED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" turns the daily phone-tree cap on. Unset or any other value leaves it off.
  PHONE_TREE_CAP_ENFORCED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" turns the per-mode call length caps on. Unset or any other value leaves them off.
  CALL_LENGTH_CAPS_ENFORCED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // No call runs longer than this, whatever CALL_LENGTH_CAPS_ENFORCED says.
  CALL_HARD_MAX_SECONDS: z.preprocess((value) => normalizeCallHardMaxSeconds(value), z.number().int().positive()),
  AMD_LEAVE_VOICEMAIL: boolish,
  AMD_UNKNOWN_POLICY: z.enum(["hangup", "connect"]).optional(),
  TWILIO_VALIDATE_SIGNATURES: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  NO_REPLY_CHECK_IN_MS: z.coerce.number().int().min(2_000).max(30_000).default(8_000),
  NO_REPLY_GOODBYE_MS: z.coerce.number().int().min(3_000).max(60_000).default(12_000),
  // Only the exact string "true" keeps Bob's goodbye from hanging up while the callee is talking: the call waits for them
  // to finish, answers what needs an answer, and hangs up after the quiet. Unset or any other value keeps today's hangup.
  NO_HANGUP_MIDSPEECH_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true", with NO_HANGUP_MIDSPEECH_ENABLED, guards Bob's goodbye (call 5bfe689f): a bare
  // thank-you is never a goodbye, words that come in while a hang-up is pending are heard out, and Bob says a short bye
  // before he ends a call himself. Unset or any other value keeps today's goodbyes.
  GOODBYE_GUARD_V2_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" turns natural turn-taking on. Unset or any other value keeps today's behaviour.
  NATURAL_TURNS_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" sends phone-tree menu keys as real digits through Twilio. Unset or any other value
  // keeps today's in-band tones.
  DTMF_OUT_OF_BAND_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" turns on the phone-tree hold and menu-name fixes. Unset or any other value keeps
  // today's phone trees.
  PHONE_TREE_HOLD_FIX_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" lets a phone-tree call go live on a person who picks up right after the menu or hold,
  // in the same transcript or the next (call e8dc526e). Unset or any other value keeps today's phone trees.
  MENU_TO_PERSON_FIX_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" drops Bob's scripted opener and default greeting on personal calls: his first turn
  // goes straight into the goal, and he says who he is only when asked. Unset or any other value keeps today's openers.
  NO_SELF_INTRO_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" drops the opening heads-up on personal calls in the owner's own voice (owner_clone) when
  // NO_SELF_INTRO_ENABLED is on too: the owner's choice, risk accepted 8:08 PM CT Oct 31, 2026. Bob still admits he is an AI when
  // sincerely asked. Lead and client-service calls never use it. Unset or any other value keeps the heads-up.
  OWN_VOICE_NO_INTRO_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" opens a live lead or casual personal person call in the owner's own voice (owner_clone) on a
  // scripted line the owner approved (Nov 5 CT, after calls a65681ba and 346a38fa opened from the model in his voice): "Hi, is
  // this {name}? Calling about {reason}."
  // sec?" on a personal call. Rendered while the phone rings, as BOB_BARGE_FIX_OPENER's template is. Client-service,
  // phone-tree, voicemail, whisper, and every other voice never change. Unset or any other value keeps today's.
  OWNER_VOICE_OPENER_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" has Bob match each person's energy on personal calls: tone, pace, and formality, a
  // reaction to what they said, and turns that do not all start the same way. Unset or any other value keeps today's.
  BOB_PERSONALITY_MIRROR_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" gives Bob attitude on personal calls that are not phone trees (call e43ca634): a quick,
  // confident comeback when someone jokes, teases, or roasts him, gentle with elders and parents, no counselor loop, and
  // only a mild line on a business errand. A call to the person it is for has him be their AI assistant. Unset or any
  // other value keeps today's.
  BOB_ATTITUDE_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" keeps a caller transcript that comes in again with its own words, the same or the first
  // of them, from counting as new speech (calls e43ca634 and 769a949f): it never cuts Bob's reply to those words, holds
  // that reply as unfinished, or reopens his goodbye. Other words are new speech. Unset or any other value keeps today's.
  REPLY_DEDUP_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" smooths Bob's turns (the Nov 3, 4:50 PM CT personal call): a caller turn that is only an
  // open-ended fragment ("What's", "Can you", "I") holds xAI's reply as unfinished, for longer than a number does, so Bob
  // does not answer half a question; and a transcript that comes in as growing partials with no item id, or a new one
  // each time (after the owner takes a call over), is written as one line, not one per partial. The hold needs natural turns.
  // Unset or any other value keeps today's.
  BOB_SMOOTH_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" turns on the barge-in and latency fix (call 72b451f0, Arrow, Nov 4, 3:48 PM CT) on live
  // personal person calls: a templated first line rendered while the phone rings, no reasoning but on a turn that needs
  // it, "Hello?" answered at once, no re-saying a cut line, no reopening the goodbye on noise, and each part of the goal
  // asked on its own. Unset or any other value keeps today's, byte for byte. Lead, client-service, phone-tree,
  // voicemail, and whisper streams never change.
  BOB_BARGE_FIX_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // BOB_BARGE_FIX_ENABLED's parts, each on by default once the main switch is on, and off only for the exact string
  // "false", so one part can be turned off on its own. With the main switch off they do nothing.
  BOB_BARGE_FIX_OPENER: z
    .string()
    .optional()
    .transform((value) => value !== "false"),
  BOB_BARGE_FIX_REASONING: z
    .string()
    .optional()
    .transform((value) => value !== "false"),
  BOB_BARGE_FIX_HELLO: z
    .string()
    .optional()
    .transform((value) => value !== "false"),
  BOB_BARGE_FIX_GOODBYE: z
    .string()
    .optional()
    .transform((value) => value !== "false"),
  BOB_BARGE_FIX_GOALS: z
    .string()
    .optional()
    .transform((value) => value !== "false"),
  BOB_BARGE_FIX_NOREPLAY: z
    .string()
    .optional()
    .transform((value) => value !== "false"),
  // Only the exact string "true" tells Bob, on a live personal call, that the goal, the notes, and the authority are
  // private context: no surprise, punchline, joke setup, amount, or secret from them before it fits, and none
  // volunteered (a call to the owner's mother, a family member, Oct 31). Unset or any other value keeps today's prompt.
  HIDDEN_CONTEXT_GUARD_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" makes Bob sound like a real person on the phone. On personal and errand calls: a short
  // "mm-hm" in the other person's long turn, a rare "uh" or restart that never touches a number or a name, a short filler
  // when his reply is slow, varied openers and short replies, and a running list of what they said. On lead,
  // client-service, and phone-tree calls only the filler and the rhythm rules, in professional words. All of Bob's audio
  // stays on Grok. Unset or any other value keeps today's.
  BOB_HUMAN_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true": a first turn the server asks for (casual hello, no-intro goal turn) carries the call's
  // session prompt, goal included. xAI's per-response instructions replace the session prompt, so without it Bob had no
  // goal and invented one ("calling about Owner's appointment", calls 04fbfc3e and fd9c057a). Unset keeps today's.
  OPENER_GOAL_FIX_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" turns on the fixes from the owner's prod test calls of 2026-11-01: a casual call's first turn
  // waits for the callee's first words, or 3 s of quiet and then a brief, neutral "Hi," (no intro either way); a phone
  // tree that reaches a one-way recording hangs up once it is plainly dead (call 0099d255); the self-ID line is said only
  // on an explicit who or name question, never on a greeting (call a22bca51); and the goodbye never sends regards to the
  // person Bob calls for (call 77153014). The grounding rule (call 21890b17) comes with BOB_HUMAN_ENABLED, not this.
  // Unset or any other value keeps today's.
  BOB_CALL_FIXES_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" keeps answering-machine detection from hanging up a personal call in person mode on
  // machine_start or unknown (call 851c67b2: machine_start on the owner's live "hello", hung up 5 s in). Such a call is dialed
  // with asynchronous AMD that waits for the greeting's end, Bob listens from answer, and only machine_end_beep,
  // machine_end_silence, or machine_end_other leave it to its voicemail behavior. Lead, client-service, and phone-tree
  // calls keep today's AMD. Unset or any other value keeps today's.
  AMD_PERSONAL_FIX_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" has a personal person call finish its goal (calls f55e484b, 5ab38317, 76bc59cb,
  // 22070ada): every part of the goal is checked before the goodbye and a missing one is asked for again in other
  // words, the person Bob calls for is named, never "him", and the last line is a goodbye, never a read-back. Lead,
  // client-service, and phone-tree calls do not change. Unset or any other value keeps today's.
  GOAL_COMPLETION_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true", with BOB_ATTITUDE_ENABLED, has a joke on a personal call get one short comeback and
  // then the open part of the goal (call 22070ada: "how about these nuts?" got a bye with the goal unfinished). A joke
  // is never a reason to end the call. Lead and client-service calls do not change. Unset or any other value keeps
  // today's, and so does BOB_ATTITUDE_ENABLED off.
  ATTITUDE_JOKE_PIVOT_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" mixes a very low, steady room tone, made in src/voice/ambience.ts, into Bob's audio
  // on personal person calls, and fills the quiet between his turns with it (the owner's choice: "quiet home room tone").
  // Lead, client-service, and phone-tree calls do not change. Unset or any other value keeps today's audio.
  BOB_AMBIENCE_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // The room tone's level in dBFS, -60 to -30 (a number outside is clamped). Unset is -45. It does nothing without
  // BOB_AMBIENCE_ENABLED.
  BOB_AMBIENCE_LEVEL_DB: z.preprocess((value) => normalizeAmbienceLevelDb(value), z.number()),
  // Only the exact string "true", with BOB_AMBIENCE_ENABLED, lets a personal person call ask for its background: home
  // (the room tone), car, outdoors, cafe, office, or rain, made in src/voice/ambience-scenes.ts (src/calls/ambience.ts).
  // A call with none takes the last one kept for its number, or home. Unset or any other value keeps today's room tone,
  // and an ambience a call asks for is kept on the call and ignored. Lead, client-service, and phone-tree calls do not
  // change, and nothing happens without BOB_AMBIENCE_ENABLED.
  BOB_AMBIENCE_PRESETS_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" fixes a personal call placed with call_mode phone_tree (call 6519f37a: a call to a recipient
  // in phone_tree mode only to skip AMD, where xAI's own reply cancelled Bob's goal turn and said "Hi, this is Grok
  // calling ... on behalf of the owner"). Bob's first turn with a live person is the server's goal turn with the call's prompt,
  // and xAI's own reply never takes its place; on a bare hello it waits at most 1.2 s for room noise; every reply the
  // server asks for carries the prompt; the tools name the person Bob calls for; and GOAL_COMPLETION_ENABLED applies.
  // Lead, client-service, and person-mode calls do not change. Unset or any other value keeps today's.
  PERSONAL_PHONE_TREE_FIX_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" anchors a personal call placed with call_mode phone_tree to its stored task. Every reply
  // the server asks for, in the menu, on hold, live, after a reconnect, a retry, or a handback, carries the call's prompt
  // (persona, goal, authority, and notes) exactly once ahead of the turn's own instructions; a reply asked before any
  // prompt is known is dropped, not sent bare; a call whose goal is missing, or whose whole prompt does not hold its
  // stored task (goal, authority, notes, identifiers, principal, persona), hangs up before Bob says a word
  // (task_missing); a person's own question heard while the menu is still being read ("Claims department. What is the
  // claim number?") takes the call live on their words; xAI's person_reached needs a person's own line to stand on; a
  // line Bob already said to the person is followed, once it has played, by one goal check; and a handback tells Bob he
  // did not hear the owner. Lead, client-service, and person-mode calls do not change. Unset or any
  // other value keeps today's.
  PHONE_TREE_TASK_ANCHOR_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" turns on the phone-tree recording fix (call b3d73233: a call placed with call_mode
  // phone_tree went live on the first words of a recording that was still playing, asked Bob's first turn 18 times as
  // the recording's pauses cut it, and then sat silent for six minutes). A far-end line that reads as a person's takes
  // the call live only once their turn is over; the far end's talk cuts Bob's first turn and has it asked again twice at
  // most; and the watch for a dead line goes on after the call is live until the far end has heard Bob. Person-mode,
  // lead, and client-service calls do not change. Unset or any other value keeps today's.
  PHONE_TREE_RECORDING_FIX_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" keeps a phone tree's dead-recording watch from treating one utterance's growing
  // transcripts as the recording played again (call 1d88e528: eight successive transcripts of a Harris County JP
  // greeting, each the words of the last and then more, hung up at 45 s with recording_repeats while the line was
  // still loud). A later line whose words begin with an earlier line's, and then go on, is that utterance still
  // playing. The same words again, or the same words with one heard differently, still hang up at 45 s. It does
  // nothing without BOB_CALL_FIXES_ENABLED's watch. Unset or any other value keeps today's.
  PHONE_TREE_PREFIX_GROWTH_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true", with AMD_PERSONAL_FIX_ENABLED, opens a personal person call fast (calls 2a87ad56 and
  // c75d2a73: Bob's first line came 2.5 s after "Hello?"): a short bare hello and 500 ms of quiet take the listening
  // call live without waiting for AMD, Bob's first turn is asked at once with no reasoning, and the room tone waits for
  // his first audio. A machine_end verdict before he has said a word still goes to voicemail. Lead, client-service, and
  // phone-tree calls do not change. Unset or any other value keeps today's, and so does AMD_PERSONAL_FIX_ENABLED off.
  PERSONAL_FAST_OPEN_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true", with BOB_HUMAN_ENABLED, checks Bob's reply on a live personal person call as its words
  // stream in (calls 98e3eba5 and 21890b17): a phone number, street address, email, name, or business claim that nothing
  // on the call gave him (the goal, the authority, the notes, whom it is to and for, the caller ID, or what they said)
  // stops the reply before more of it plays, Bob says "Sorry, I don't have that on me. Owner can follow up with you."
  // instead, and the model is told the detail was not real. A reply with nothing made up in it is not touched or held.
  // Lead, client-service, and phone-tree calls do not change. Unset or any other value keeps today's, and so does
  // BOB_HUMAN_ENABLED off.
  BOB_GROUNDING_GUARD_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" ends a live personal person call that is closing (call 3d9c5c59: a goodbye loop of
  // "Bye now" and "Same to you" for 334 s): once Bob says bye after the goal is done, or both have said bye, the call
  // hangs up about 2 s after his last audio plays, after two goodbye exchanges at most, or 15 s into closing, whatever
  // the model does. ATTITUDE_JOKE_PIVOT_ENABLED with BOB_ATTITUDE_ENABLED turns this on for its calls too. Lead,
  // client-service, and phone-tree calls do not change. Unset or any other value keeps today's.
  GOODBYE_LOOP_CAP_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" keeps a personal call's opt-outs for a person to review (call 28c49fa2): only a clear ask
  // not to be called counts, nothing goes on the do-not-call list, and nothing is read out. Lead and client-service calls
  // keep today's strict opt-outs. Unset or any other value keeps today's.
  PERSONAL_OPT_OUT_REVIEW_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" keeps personal calls off the business and lead script (call 28c49fa2): no "calling for
  // The owner:" opener, no asking for the person or whether the person it calls for is available, and no quote script or
  // carrier talk unless the goal asks for it. Unset or any other value keeps today's.
  PERSONAL_SCOPE_FIX_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" adds each call's own names to the transcriber's key terms (follow-up 9b): whom it
  // calls, whom it calls for, and the people and places in its goal and notes ("Sam and E's", call 1f824222), after the
  // static ones, deduped, at most 100, never a phone number, an email, or a policy number. Unset or any other value
  // keeps today's.
  VOICE_KEYTERMS_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // "high" asks Grok Voice for reasoning on personal calls in person mode only, role-play and chatting (follow-up 9c).
  // Lead, client-service, and phone-tree calls stay on "none". Unset, "none", or any other value keeps "none" everywhere.
  VOICE_REASONING_ROLEPLAY: z
    .string()
    .optional()
    .transform((value): "none" | "high" => (value === "high" ? "high" : "none")),
  VAD_THRESHOLD: envNumber(0.1, 0.9, false),
  VAD_SILENCE_MS: envNumber(0, 10_000, true),
  VAD_PREFIX_MS: envNumber(0, 10_000, true),
  BARGE_MIN_MS: envNumber(0, 3_000, true),
  // Only the exact string "true" turns the human conversation style on. Unset or any other value keeps today's calls.
  HUMAN_STYLE_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  AGENT_CONFIG_PATH: z.string().min(1).default("./config/agent.json"),
  AGENT_VOICE: z.string().optional(),
  TRANSCRIPT_RETENTION_DAYS: z.coerce.number().int().min(0).default(30),
  XAI_REALTIME_URL: z.string().default("wss://api.x.ai/v1/realtime"),
  TRANSFER_TO_NUMBER: z.string().default(""),
  OWNER_NAME: z.string().default(""),
  ASSISTANT_NAME: z.string().default(""),
  PERSONAL_ON_BEHALF_OF: z.string().default(""),
  PERSONAL_PERSONA_NAME: z.string().default(DEFAULT_PERSONAL_PERSONA_NAME),
  // Only the exact string "true" makes personal calls casual. Unset or any other value keeps every call as today.
  PERSONAL_CASUAL_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" adds "It's Bob, the owner's AI" to the casual opener. It does nothing without PERSONAL_CASUAL_ENABLED.
  PERSONAL_OPENER_SELF_ID: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" turns on Bob's style v2: the shorter business opener, the style block on every live
  // prompt, and the casual and Vietnamese wording fixes. Unset or any other value keeps every call as today.
  BOB_STYLE_V2_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" turns on the first-turn fix: a casual call's first turn answers a hello xAI caught no
  // words of, hears a short hello, and gives way to the callee, and personal prompts make up no reason and no
  // self-introduction. Unset or any other value keeps every call as today.
  FIRST_TURN_FIX_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  FIRST_TURN_VAD_THRESHOLD: envNumber(0.1, 0.9, false),
  PERSONAL_DEFAULT_VOICE: z.string().default(""),
  PERSONAL_SALES_OVERRIDE_ENABLED: z.preprocess(
    (value) => normalizeSalesOverrideEnabled(value),
    z.boolean(),
  ),
  DEFAULT_VOICE_ID: z.string().default(""),
  DEFAULT_VOICE: z.string().default("eve"),
  ALLOWED_VOICES: z.string().default("eve,ara,rex,sal,leo"),
  OWNER_VOICE_IDS: z.string().default(""),
  // Only the exact string "true" turns Vietnamese mode on. Unset or any other value keeps every call as today.
  VIETNAMESE_MODE_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" adds the per-turn turn_trace and opener_trace events. Unset or any other value adds none.
  LATENCY_TRACE_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" gives xAI 800 ms, not 1.5 s, to reply on its own after a handback. It needs natural turns.
  FAST_HANDBACK_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" pauses the assistant once the caller's voice is confirmed over it. It needs natural turns.
  FAST_BARGE_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" shortens the casual hello wait and plays an opener rendered while the phone rings.
  FAST_OPENER_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  // Only the exact string "true" keeps a Vietnamese call's replies in Vietnamese. It does nothing without Vietnamese mode.
  VI_LANGUAGE_LOCK_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  RECORD_CALLS: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  RECORDING_NOTICE: z.string().default("This call may be recorded."),
  // Only the exact string "true" starts a call's recording at answer, before answering-machine detection decides,
  // through Twilio's call recordings API. Unset or any other value keeps Record=true on the dial, as today.
  RECORD_FROM_ANSWER_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  LIVE_PORTAL_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  // Only the exact string "true" turns the portal soundboard on. Unset or any other value leaves it off.
  PORTAL_SOUNDBOARD_ENABLED: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  PORTAL_SETUP_TOKEN: z.string().default(""),
  PORTAL_SESSION_SECRET: z.string().default(""),
  PORTAL_REGISTRATION_OPEN: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  PORTAL_ORIGIN: z.string().default(""),
  PORTAL_TITLE: z.string().default("Grok Call Portal"),
  PORTAL_RP_NAME: z.string().default("Grok Call Portal"),
  PORTAL_RP_ID: z.string().default(""),
});

export type AppEnv = z.infer<typeof rawEnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv): AppEnv {
  const parsed = rawEnvSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Invalid environment:\n${details.join("\n")}`);
  }
  const env = parsed.data;
  const rawBaseUrl = env.PUBLIC_BASE_URL.trim()
    || (env.RAILWAY_PUBLIC_DOMAIN.trim() ? `https://${env.RAILWAY_PUBLIC_DOMAIN.trim().replace(/^https?:\/\//i, "")}` : "");
  if (!rawBaseUrl) {
    throw new Error("PUBLIC_BASE_URL is required (or set RAILWAY_PUBLIC_DOMAIN on Railway).");
  }
  let parsedBaseUrl: URL;
  try {
    parsedBaseUrl = new URL(rawBaseUrl);
  } catch {
    throw new Error("PUBLIC_BASE_URL must be a valid URL.");
  }
  env.PUBLIC_BASE_URL = rawBaseUrl.replace(/\/+$/, "");
  if (env.NODE_ENV === "production" && !env.PUBLIC_BASE_URL.startsWith("https://")) {
    throw new Error("PUBLIC_BASE_URL must be https in production.");
  }
  const rawBehalf = env.PERSONAL_ON_BEHALF_OF.trim() || env.OWNER_NAME.trim();
  const behalf = rawBehalf.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (behalf.length > 80) throw new Error("OWNER_NAME / PERSONAL_ON_BEHALF_OF must be 80 characters or fewer.");
  env.PERSONAL_ON_BEHALF_OF = behalf;
  env.OWNER_NAME = behalf;
  const rawPersona = env.ASSISTANT_NAME.trim() || env.PERSONAL_PERSONA_NAME.trim();
  const persona = rawPersona.replace(/\s+/g, " ").trim() || DEFAULT_PERSONAL_PERSONA_NAME;
  if (!PERSONA_NAME_PATTERN.test(persona)) {
    throw new Error("ASSISTANT_NAME / PERSONAL_PERSONA_NAME must be a name of one to three words and up to 40 characters, such as Alex.");
  }
  if (behalf && persona.toLowerCase() === behalf.toLowerCase()) {
    throw new Error("ASSISTANT_NAME cannot match OWNER_NAME. The assistant is not the person it calls for.");
  }
  env.PERSONAL_PERSONA_NAME = persona;
  env.ASSISTANT_NAME = persona;
  const configured = (env.DEFAULT_VOICE_ID.trim() || env.DEFAULT_VOICE.trim()).toLowerCase() || "eve";
  if (!VOICE_ID_PATTERN.test(configured)) {
    throw new Error("DEFAULT_VOICE must be 2 to 32 lowercase letters or digits, such as eve.");
  }
  env.DEFAULT_VOICE = configured;
  env.DEFAULT_VOICE_ID = configured;
  env.ALLOWED_VOICES = normalizeAllowedVoices(env.ALLOWED_VOICES, configured);
  env.OWNER_VOICE_IDS = normalizeOptionalVoiceList(env.OWNER_VOICE_IDS);
  env.PORTAL_TITLE = env.PORTAL_TITLE.trim() || "Grok Call Portal";
  env.PORTAL_RP_NAME = env.PORTAL_RP_NAME.trim() || env.PORTAL_TITLE;
  env.PERSONAL_DEFAULT_VOICE = env.PERSONAL_DEFAULT_VOICE.trim().toLowerCase();
  const notice = env.RECORDING_NOTICE.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (notice.length > 200) throw new Error("RECORDING_NOTICE must be 200 characters or fewer.");
  env.RECORDING_NOTICE = notice || "This call may be recorded.";
  const transferTo = env.TRANSFER_TO_NUMBER.trim();
  if (transferTo) {
    const parsed = parseE164(transferTo);
    if (!parsed.ok) throw new Error(`TRANSFER_TO_NUMBER ${parsed.message}`);
    env.TRANSFER_TO_NUMBER = parsed.phone;
  } else {
    env.TRANSFER_TO_NUMBER = "";
  }
  env.ALLOWED_CALLER_IDS = normalizeE164List(env.ALLOWED_CALLER_IDS, "ALLOWED_CALLER_IDS");
  env.DNC_TEST_ALLOWLIST = normalizeE164List(env.DNC_TEST_ALLOWLIST, "DNC_TEST_ALLOWLIST");
  if (env.LIVE_PORTAL_ENABLED) {
    if (env.PORTAL_SESSION_SECRET.trim().length < 32) {
      throw new Error("PORTAL_SESSION_SECRET must be at least 32 characters when the live portal is on.");
    }
    env.PORTAL_SESSION_SECRET = env.PORTAL_SESSION_SECRET.trim();
    const rawPortalOrigin = env.PORTAL_ORIGIN.trim() || (parsedBaseUrl.protocol === "https:" ? parsedBaseUrl.origin : "");
    const origin = portalOrigin(rawPortalOrigin);
    env.PORTAL_ORIGIN = origin.origin;
    env.PORTAL_RP_ID = portalRpId(origin.hostname, env.PORTAL_RP_ID);
  } else {
    env.PORTAL_ORIGIN = "";
    env.PORTAL_RP_ID = "";
  }
  if (env.LIVE_PORTAL_ENABLED && env.PORTAL_REGISTRATION_OPEN) {
    if (env.PORTAL_SETUP_TOKEN.trim().length < 24) {
      throw new Error(
        "PORTAL_SETUP_TOKEN must be at least 24 characters when the live portal is on and registration is open.",
      );
    }
    env.PORTAL_SETUP_TOKEN = env.PORTAL_SETUP_TOKEN.trim();
  } else {
    env.PORTAL_SETUP_TOKEN = env.PORTAL_SETUP_TOKEN.trim();
  }
  return env;
}

function portalOrigin(value: string): URL {
  const raw = value.trim();
  if (!raw) throw new Error("PORTAL_ORIGIN is required when the live portal is on.");
  if (raw.endsWith("/")) throw new Error("PORTAL_ORIGIN must not have a trailing slash.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("PORTAL_ORIGIN must be an https origin.");
  }
  if (url.protocol !== "https:") throw new Error("PORTAL_ORIGIN must be an https origin.");
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("PORTAL_ORIGIN must be an https origin with no path.");
  }
  if (raw !== url.origin) throw new Error("PORTAL_ORIGIN must be an https origin with no path.");
  return url;
}

function portalRpId(hostname: string, requested: string): string {
  const rp = (requested.trim() || hostname).toLowerCase();
  if (rp === hostname || hostname.endsWith(`.${rp}`)) return rp;
  throw new Error("PORTAL_RP_ID must be the portal hostname or a parent domain.");
}

export function loadAgentConfig(filePath: string, voiceOverride?: string): AgentConfig {
  const absolute = path.resolve(filePath);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(absolute, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read agent config at ${absolute}: ${message}`);
  }
  if (voiceOverride && voiceOverride.trim()) {
    if (raw && typeof raw === "object") {
      (raw as { voice?: string }).voice = voiceOverride.trim().toLowerCase();
    }
  }
  const parsed = agentConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Invalid agent config:\n${details.join("\n")}`);
  }
  return parsed.data;
}

export const VOICE_ID_PATTERN = /^[a-z0-9]{2,32}$/;

export interface VoicePersona {
  displayName: string;
  isOwnerClone?: boolean;
}

export const VOICE_PERSONAS: Record<string, VoicePersona> = {};

export type VoiceKind = "owner_clone" | "neutral";

export function ownerVoiceIds(env?: Pick<AppEnv, "OWNER_VOICE_IDS">): string[] {
  if (!env?.OWNER_VOICE_IDS) return [];
  return env.OWNER_VOICE_IDS.split(",").filter(Boolean);
}

export function voicePersona(voiceId: string, env?: Pick<AppEnv, "OWNER_VOICE_IDS" | "OWNER_NAME">): VoicePersona & { isOwnerClone: boolean } {
  const id = voiceId.trim().toLowerCase();
  const ownerLabel = env?.OWNER_NAME ? `${env.OWNER_NAME}'s assistant` : "The owner's assistant";
  const found = VOICE_PERSONAS[id];
  if (found) return { displayName: found.displayName, isOwnerClone: found.isOwnerClone === true };
  if (id && ownerVoiceIds(env).includes(id)) {
    return { displayName: ownerLabel, isOwnerClone: true };
  }
  return { displayName: ownerLabel, isOwnerClone: false };
}

export function voiceKind(voiceId: string | null | undefined, env?: Pick<AppEnv, "OWNER_VOICE_IDS" | "OWNER_NAME">): VoiceKind {
  const id = (voiceId ?? "").trim().toLowerCase();
  if (id && voicePersona(id, env).isOwnerClone) return "owner_clone";
  return "neutral";
}

export function allowedVoiceIds(env: AppEnv): string[] {
  return env.ALLOWED_VOICES.split(",").filter(Boolean);
}

export function normalizeAllowedVoices(raw: string, fallback = "eve"): string {
  const parts = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return fallback;
  for (const part of parts) {
    if (!VOICE_ID_PATTERN.test(part)) {
      throw new Error("ALLOWED_VOICES entries must be 2 to 32 lowercase letters or digits.");
    }
  }
  return [...new Set(parts)].join(",");
}

export function normalizeOptionalVoiceList(raw: string): string {
  const parts = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  for (const part of parts) {
    if (!VOICE_ID_PATTERN.test(part)) {
      throw new Error("OWNER_VOICE_IDS entries must be 2 to 32 lowercase letters or digits.");
    }
  }
  return [...new Set(parts)].join(",");
}

/** Numbers besides TWILIO_FROM_NUMBER that from_number may ask for. Twilio must still list each one on the account. */
export function allowedCallerIds(env: AppEnv): string[] {
  return env.ALLOWED_CALLER_IDS.split(",").filter(Boolean);
}

/**
 * DNC_TEST_ALLOWLIST (call 04ed11e1): the owner's own test numbers. A lead dial to one of them, matched exactly, skips only the
 * national do-not-call lookup, so a test call can be placed while NATIONAL_DNC_MODE stays fail_closed or http for every
 * other number. Consent, calling hours, the internal do-not-call list, caller ID, and the call caps still apply to it.
 */
export function dncTestAllowlist(env: Pick<AppEnv, "DNC_TEST_ALLOWLIST">): string[] {
  return env.DNC_TEST_ALLOWLIST.split(",").filter(Boolean);
}

/** A comma-separated list of E.164 numbers, each trimmed and parsed, once each. An entry that is not one stops startup. */
function normalizeE164List(raw: string, name: string): string {
  const numbers = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const parsed = parseE164(part);
      if (!parsed.ok) throw new Error(`${name} entries must be E.164 numbers, like +17135551212, separated by commas.`);
      return parsed.phone;
    });
  return [...new Set(numbers)].join(",");
}

export function resolveRequestedVoice(
  requested: unknown,
  env: AppEnv,
): { ok: true; voice: string } | { ok: false; code: "VOICE_NOT_ALLOWED"; message: string } {
  if (requested == null || (typeof requested === "string" && !requested.trim())) {
    return { ok: true, voice: env.DEFAULT_VOICE };
  }
  if (typeof requested !== "string") {
    return { ok: false, code: "VOICE_NOT_ALLOWED", message: "That voice is not allowed." };
  }
  const voice = requested.trim().toLowerCase();
  if (!VOICE_ID_PATTERN.test(voice) || !allowedVoiceIds(env).includes(voice)) {
    return { ok: false, code: "VOICE_NOT_ALLOWED", message: "That voice is not allowed." };
  }
  return { ok: true, voice };
}

export function applyRuntimeVoice(agent: AgentConfig, env: AppEnv): AgentConfig {
  return {
    ...agent,
    voice: env.DEFAULT_VOICE,
    personal: { ...agent.personal, defaultVoice: env.DEFAULT_VOICE },
  };
}

export function applyAmdOverrides(agent: AgentConfig, env: AppEnv): AgentConfig {
  return {
    ...agent,
    amd: {
      ...agent.amd,
      leaveVoicemail: env.AMD_LEAVE_VOICEMAIL ?? agent.amd.leaveVoicemail,
      unknownPolicy: env.AMD_UNKNOWN_POLICY ?? agent.amd.unknownPolicy,
    },
  };
}

export interface Readiness {
  ok: boolean;
  missing: string[];
}

export function dialReadiness(env: AppEnv): Readiness {
  const missing: string[] = [];
  if (!env.XAI_API_KEY) missing.push("XAI_API_KEY");
  if (!env.TWILIO_ACCOUNT_SID) missing.push("TWILIO_ACCOUNT_SID");
  if (!env.TWILIO_AUTH_TOKEN) missing.push("TWILIO_AUTH_TOKEN");
  if (!env.PUBLIC_BASE_URL) missing.push("PUBLIC_BASE_URL");
  if (env.REQUIRE_VERIFIED_CALLER_ID) {
    if (!env.TWILIO_FROM_NUMBER) missing.push("TWILIO_FROM_NUMBER");
  } else if (!env.TWILIO_FROM_NUMBER && !env.TWILIO_FALLBACK_FROM_NUMBER) {
    missing.push("TWILIO_FROM_NUMBER or TWILIO_FALLBACK_FROM_NUMBER");
  }
  if (env.NATIONAL_DNC_MODE === "http" && !env.NATIONAL_DNC_WEBHOOK_URL) {
    missing.push("NATIONAL_DNC_WEBHOOK_URL");
  }
  return { ok: missing.length === 0, missing };
}
