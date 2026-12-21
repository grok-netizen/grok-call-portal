import { randomBytes, randomUUID } from "node:crypto";
import type { AgentConfig, AppEnv } from "../config.js";
import { allowedCallerIds, bargeFixParts, dialReadiness, dncTestAllowlist, resolveRequestedVoice, voiceKind } from "../config.js";
import type { Store, CallRecord } from "../db.js";
import { DNC_TEST_ALLOWLIST_SOURCE, type NationalDncResult, type NationalDncScrubber } from "../compliance/national-dnc.js";
import { validateConsent, type ConsentInput } from "../compliance/consent.js";
import { checkCallingHours } from "../compliance/hours.js";
import { parseE164 } from "../compliance/phone.js";
import {
  cachedCallerIdLookup,
  callerIdOverrideFailed,
  isUnverifiedCallerIdError,
  resolveCallerIdOverride,
  selectCallerId,
  wantsCallerIdOverride,
  type CallerIdListing,
  type CallerIdOverride,
  type CallerIdSource,
} from "./caller-id.js";
import { AMBIENCE_INVALID, chooseAmbience, parseAmbience, type AmbiencePreset } from "./ambience.js";
import { latencySummary } from "./latency.js";
import {
  AMD_DETECTION_TIMEOUT_SECONDS,
  AMD_SILENCE_TIMEOUT_MS,
  AMD_SPEECH_END_THRESHOLD_MS,
  AMD_SPEECH_THRESHOLD_MS,
  amdTerminal,
  decideAmd,
  decideAsyncAmd,
  machineDetectionMode,
  personalAmdFix,
  personalAmdFixReason,
  PERSONAL_AMD_FIX_LISTEN,
  type AmdPolicy,
} from "./amd.js";
import { screenerMessageIsIntroduction, type ScreenerResult } from "../voice/screener.js";
import {
  mapTwilioCallStatus,
  outcomeForTerminalStatus,
  TERMINAL_STATUSES,
  transition,
  type CallOutcome,
  type CallStatus,
} from "./state.js";
import {
  casualPersonalCall,
  fallbackPersonalSummary,
  hangupParty,
  containsPersonalInsuranceLanguage,
  INSURANCE_LANGUAGE_REASON,
  leadMaxDuration,
  looksLikeSalesPitch,
  openerFromGoal,
  parseSalesOverride,
  PHONE_TREE_DAILY_CAP,
  SALES_OVERRIDE_DAILY_CAP,
  parseCallMode,
  parseMaxDuration,
  parseOutcomeSummary,
  personalResultFromArgs,
  personalScreenerProblem,
  personalVoicemailProblem,
  resolveCasualGreeting,
  resolveLeadOpener,
  resolvePersonalGreeting,
  sanitizePersonalName,
  screenedNoAnswerSummary,
  screenedVoicemailSummary,
  voicemailCutShortSummary,
  voicemailSteps,
  voicemailSummary,
  type CallMode,
  type CallType,
  type PersonalResult,
  type VoicemailBehavior,
} from "./personal.js";
import type { CreateCallRequest, Telephony } from "./twilio.js";
import { streamUrl } from "./twilio.js";
import {
  parseLeadLanguage,
  pick,
  speaksVietnamese,
  vietnamesePersonalScreenerProblem,
  vietnameseScriptProblem,
  vietnameseTransferAnnouncement,
} from "./vietnamese.js";
import {
  canonicalRecordingUrl,
  isRecordingSid,
  RECORDING_LINK_TTL_MS,
  recordingStatus,
  stripRecordingNotice,
} from "./recording.js";
import { endLiveSession } from "../voice/live-sessions.js";
import { forgetMailbox, humanWasHeard, signalMailbox } from "../voice/mailbox.js";
import { hangupTwiml, keysTwiml, streamTwiml } from "../http/twiml.js";
import { isMenuKeys } from "../voice/dtmf.js";
import type { Logger } from "../logger.js";
import { maskPhone, maskPhonesIn } from "../logger.js";
import {
  buildTransferBrief,
  checkTransferHours,
  dialTwiml,
  interpretDialResult,
  liveTransferBlocked,
  parseTransferBrief,
  transferCallerId,
  transferEndedTwiml,
  transferFallbackTwiml,
  whisperTwiml,
  type TransferBrief,
  type TransferDecision,
} from "./transfer.js";


function parseScreenerMessage(value: unknown): { ok: true; message: string | null } | { ok: false; message: string } {
  if (value === undefined || value === null || value === "") return { ok: true, message: null };
  if (typeof value !== "string") return { ok: false, message: "screener_message must be text." };
  const raw = value.replace(/\s+/g, " ").trim();
  if (!raw) return { ok: true, message: null };
  if (raw.length > 200) return { ok: false, message: "screener_message must be 200 characters or fewer." };
  const message = stripRecordingNotice(raw);
  return { ok: true, message: message || null };
}

function elapsedSeconds(fromIso: string | null, toIso: string): number | null {
  if (!fromIso) return null;
  const ms = new Date(toIso).getTime() - new Date(fromIso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.round(ms / 1000);
}

/** keepLive's event: a call AMD sent to voicemail turned out to have a person on it. */
const KEPT_LIVE = "human greeting kept the call live";

/** A machine result, and the call went live anyway: keepLive said so, or AMD's result came after a person ("-> live"). */
function wentLiveAfterMachine(events: readonly { type: string; detail: string | null }[]): boolean {
  return events.some((event) => event.type === "amd" && (event.detail === KEPT_LIVE || / -> live$/.test(event.detail ?? "")));
}

export interface PlaceCallInput {
  name?: unknown;
  phone?: unknown;
  timezone?: unknown;
  notes?: unknown;
  /** Read only with VIETNAMESE_MODE_ENABLED on. Off, lead calls ignore it. */
  language?: unknown;
  consent?: ConsentInput;
  idempotencyKey?: string | null;
  voice?: unknown;
  client_context?: unknown;
  from_number?: unknown;
}

export interface CallBody {
  id: string;
  status: CallStatus;
  outcome: CallOutcome | null;
  phone: string;
  leadName: string;
  fromNumber: string | null;
  callerIdSource: CallerIdSource | null;
  twilioCallSid: string | null;
  durationSeconds: number | null;
  callbackTime: string | null;
  productInterest: string | null;
  answeredBy: string | null;
  refusalCode: string | null;
  error: string | null;
  transferStatus: CallRecord["transferStatus"];
  transferTo: string | null;
  transferDetail: string | null;
  type: CallType;
  voice: string | null;
  outcomeSummary: PersonalResult | null;
  hangupReason: string | null;
  recording: {
    sid: string | null;
    durationSeconds: number | null;
    status: string | null;
  };
  screener: { result: ScreenerResult | null; phrase: string | null } | null;
  salesOverride:
    | { reason: string; bypassedRule: string | null }
    | { reason: string; matchedRule: string | null }
    | null;
  callMode: CallMode | null;
  createdAt: string;
  code?: string;
}

export interface PlaceCallResult {
  httpStatus: number;
  body: CallBody;
}

function presentSalesOverride(call: CallRecord): CallBody["salesOverride"] {
  if (!call.salesOverride) return null;
  const reason = call.salesOverrideReason ?? "";
  if (
    call.refusalCode === "SALES_REFUSED" ||
    call.refusalCode === "SALES_OVERRIDE_DISABLED" ||
    call.refusalCode === "SALES_OVERRIDE_CAP"
  ) {
    return { reason, matchedRule: call.salesOverrideRule };
  }
  return { reason, bypassedRule: call.salesOverrideRule };
}

function publicCall(call: CallRecord, extra?: { error?: string; code?: string }): CallBody {
  return {
    id: call.id,
    status: call.status,
    outcome: call.outcome,
    phone: call.phone,
    leadName: call.leadName,
    fromNumber: call.fromNumber,
    callerIdSource: call.callerIdSource,
    twilioCallSid: call.twilioCallSid,
    durationSeconds: call.durationSeconds,
    callbackTime: call.callbackTime,
    productInterest: call.productInterest,
    answeredBy: call.answeredBy,
    refusalCode: call.refusalCode,
    error: extra?.error ?? call.error,
    transferStatus: call.transferStatus,
    transferTo: call.transferTo,
    transferDetail: call.transferDetail,
    type: call.callType,
    voice: call.voice,
    outcomeSummary: parseOutcomeSummary(call.outcomeSummary),
    hangupReason: call.hangupReason,
    recording: {
      sid: call.recordingSid,
      durationSeconds: call.recordingDurationSeconds,
      status: call.recordingStatus,
    },
    screener:
      call.screenerPhrase || call.screenerResult
        ? {
            phrase: call.screenerPhrase,
            result: (call.screenerResult as ScreenerResult | null) ?? null,
          }
        : null,
    salesOverride: presentSalesOverride(call),
    callMode: call.callType === "personal" ? call.callMode : null,
    createdAt: call.createdAt,
    code: extra?.code ?? call.refusalCode ?? undefined,
  };
}

export function detailCall(call: CallRecord, store: Store) {
  const events = store.listEvents(call.id);
  return {
    ...publicCall(call),
    timezone: call.timezone,
    notes: call.notes,
    consent: {
      timestamp: call.consentTimestamp,
      source: call.consentSource,
      text: call.consentText,
    },
    nationalDnc: call.nationalDnc,
    startedAt: call.startedAt,
    answeredAt: call.answeredAt,
    endedAt: call.endedAt,
    outcomeDetail: call.outcomeDetail,
    transferAttemptedAt: call.transferAttemptedAt,
    recipient: call.recipient,
    onBehalfOf: call.onBehalfOf,
    goal: call.goal,
    authority: call.authority,
    voicemailBehavior: call.voicemailBehavior,
    // The voicemail_message the call was placed with, as stored. Null: none was given.
    voicemailMessage: call.voicemailMessage,
    language: call.language,
    allowTransfer: call.allowTransfer,
    maxDurationSeconds: call.maxDurationSeconds,
    greeting: call.greeting,
    transcript: store.listTranscript(call.id).map((line) => ({
      speaker: line.speaker,
      text: line.text,
      at: line.createdAt,
    })),
    events,
    latency: latencySummary(events),
  };
}

function blankCall(partial: {
  id: string;
  now: string;
  name: string;
  phone: string;
  timezone: string;
  notes: string | null;
  consentTimestamp: string;
  consentSource: string;
  consentText: string | null;
  status: CallStatus;
  outcome: CallOutcome | null;
  refusalCode: string | null;
  error: string | null;
  idempotencyKey: string | null;
  nationalDnc: string | null;
  streamToken: string | null;
  callType?: CallType;
  recipient?: string | null;
  onBehalfOf?: string | null;
  goal?: string | null;
  authority?: string | null;
  voice?: string | null;
  voicemailBehavior?: VoicemailBehavior | null;
  voicemailMessage?: string | null;
  language?: string | null;
  allowTransfer?: boolean;
  maxDurationSeconds?: number | null;
  outcomeSummary?: string | null;
  greeting?: string | null;
  hangupReason?: string | null;
  clientRelationship?: string | null;
  screenerMessage?: string | null;
  salesOverride?: boolean;
  salesOverrideReason?: string | null;
  salesOverrideRule?: string | null;
  callMode?: CallMode;
  clientContext?: string | null;
  ambience?: AmbiencePreset | null;
}): CallRecord {
  const callType = partial.callType ?? "lead";
  return {
    id: partial.id,
    idempotencyKey: partial.idempotencyKey,
    leadName: partial.name,
    phone: partial.phone,
    timezone: partial.timezone,
    notes: partial.notes,
    consentTimestamp: partial.consentTimestamp,
    consentSource: partial.consentSource,
    consentText: partial.consentText,
    status: partial.status,
    outcome: partial.outcome,
    outcomeDetail: null,
    refusalCode: partial.refusalCode,
    fromNumber: null,
    callerIdSource: null,
    twilioCallSid: null,
    streamToken: partial.streamToken,
    answeredBy: null,
    callbackTime: null,
    productInterest: null,
    nationalDnc: partial.nationalDnc,
    startedAt: null,
    answeredAt: null,
    endedAt: partial.status === "refused" ? partial.now : null,
    durationSeconds: null,
    error: partial.error,
    transferStatus: null,
    transferTo: null,
    transferDetail: null,
    transferAttemptedAt: null,
    callType,
    recipient: partial.recipient ?? null,
    onBehalfOf: partial.onBehalfOf ?? null,
    goal: partial.goal ?? null,
    authority: partial.authority ?? null,
    voice: partial.voice ?? null,
    voicemailBehavior: partial.voicemailBehavior ?? null,
    voicemailMessage: partial.voicemailMessage ?? null,
    language: partial.language ?? null,
    allowTransfer: partial.allowTransfer ?? callType === "lead",
    maxDurationSeconds: partial.maxDurationSeconds ?? null,
    outcomeSummary: partial.outcomeSummary ?? null,
    greeting: partial.greeting ?? null,
    hangupReason: partial.hangupReason ?? null,
    clientRelationship: partial.clientRelationship ?? null,
    recordingSid: null,
    recordingUrl: null,
    recordingStatus: null,
    recordingDurationSeconds: null,
    recordingAccessToken: null,
    recordingAccessExpiresAt: null,
    screenerMessage: partial.screenerMessage ?? null,
    screenerPhrase: null,
    screenerResult: null,
    salesOverride: partial.salesOverride === true,
    salesOverrideReason: partial.salesOverrideReason ?? null,
    salesOverrideRule: partial.salesOverrideRule ?? null,
    callMode: partial.callMode ?? "person",
    clientContext: partial.clientContext ?? null,
    ...(partial.ambience ? { ambience: partial.ambience } : {}),
    createdAt: partial.now,
    updatedAt: partial.now,
  };
}

export class CallService {
  constructor(
    private readonly deps: {
      store: Store;
      env: AppEnv;
      agent: AgentConfig;
      telephony: Telephony;
      nationalDnc: NationalDncScrubber;
      now: () => Date;
      log: Logger;
      /** FAST_OPENER_ENABLED: a call was just dialed and is ringing. */
      onDialed?: (call: CallRecord) => void;
    },
  ) {}

  /** The onDialed hook. Nothing it does can fail a dial that already went out. */
  private dialed(call: CallRecord): void {
    try {
      this.deps.onDialed?.(call);
    } catch (error) {
      this.deps.log.warn("dialed hook failed", { callId: call.id, message: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Twilio's answer on whether a from_number is on the account, reused for a while (see cachedCallerIdLookup). */
  private readonly lookupCallerId = cachedCallerIdLookup(
    (phone) => this.deps.telephony.findCallerId(phone),
    () => this.deps.now(),
  );

  async placePersonal(
    input: {
      to?: unknown;
      recipient?: unknown;
      on_behalf_of?: unknown;
      goal?: unknown;
      authority?: unknown;
      voice?: unknown;
      voicemail?: unknown;
      voicemail_behavior?: unknown;
      voicemail_message?: unknown;
      max_duration_seconds?: unknown;
      notes?: unknown;
      context?: unknown;
      language?: unknown;
      timezone?: unknown;
      greeting?: unknown;
      allow_transfer?: unknown;
      screener_message?: unknown;
      sales_override?: unknown;
      sales_override_reason?: unknown;
      call_mode?: unknown;
      ambience?: unknown;
      from_number?: unknown;
      idempotencyKey?: string | null;
    },
    idempotencyKey?: string | null,
  ): Promise<PlaceCallResult> {
    const key = input.idempotencyKey ?? idempotencyKey ?? null;
    const now = this.deps.now();
    if (key) {
      const existing = this.deps.store.getCallByIdempotency(key);
      if (existing) {
        const status = existing.status === "refused" ? 422 : 200;
        return { httpStatus: status, body: publicCall(existing) };
      }
    }
    const ready = dialReadiness(this.deps.env);
    if (!ready.ok) {
      return {
        httpStatus: 503,
        body: {
          id: "",
          status: "failed",
          outcome: null,
          phone: "",
          leadName: "",
          fromNumber: null,
          callerIdSource: null,
          twilioCallSid: null,
          durationSeconds: null,
          hangupReason: null,
          recording: { sid: null, durationSeconds: null, status: null },
          screener: null,
          callbackTime: null,
          productInterest: null,
          answeredBy: null,
          refusalCode: "NOT_CONFIGURED",
          error: `Dialing is not configured. Missing ${ready.missing.join(", ")}.`,
          transferStatus: null,
          transferTo: null,
          transferDetail: null,
          type: "personal",
          voice: null,
          outcomeSummary: null,
          salesOverride: null,
          callMode: null,
          createdAt: now.toISOString(),
          code: "NOT_CONFIGURED",
        },
      };
    }

    const reject = (message: string) => this.rejectShape(message, "personal");
    const recipient = typeof input.recipient === "string" ? sanitizePersonalName(input.recipient, 120) : "";
    if (recipient.length < 1) return reject("Recipient is required. Say who the assistant should ask for.");
    const rawGoal = typeof input.goal === "string" ? input.goal : "";
    const goalOpener = openerFromGoal(rawGoal);
    const goal = rawGoal.replace(/\s+/g, " ").trim();
    if (goal.length < 8 || goal.length > 2000) {
      return reject("Goal is required, between 8 and 2000 characters.");
    }
    if (typeof input.to !== "string") return reject("Phone is required.");
    const phone = parseE164(input.to);
    if (!phone.ok) return reject(phone.message);

    const authority =
      typeof input.authority === "string" && input.authority.trim()
        ? input.authority.replace(/\s+/g, " ").trim().slice(0, 2000)
        : null;
    const noteParts = [input.context, input.notes].filter((part): part is string => typeof part === "string" && part.trim().length > 0);
    const notes = noteParts.length ? noteParts.join("\n").trim().slice(0, 2000) : null;
    const language =
      typeof input.language === "string" && input.language.trim()
        ? sanitizePersonalName(input.language, 32)
        : null;
    if (language && !/^[A-Za-z][A-Za-z -]{0,31}$/.test(language) && !speaksVietnamese(this.deps.env, language)) {
      return reject("Language must be a short name, such as en or Spanish.");
    }
    const onBehalfOf = sanitizePersonalName(
      typeof input.on_behalf_of === "string" && input.on_behalf_of.trim()
        ? input.on_behalf_of
        : this.deps.env.PERSONAL_ON_BEHALF_OF || this.deps.agent.personal.onBehalfOf,
    );
    if (!onBehalfOf) return reject("on_behalf_of is empty.");
    const selected = resolveRequestedVoice(input.voice, this.deps.env);
    const voice = selected.ok ? selected.voice : this.deps.env.DEFAULT_VOICE;
    // PERSONAL_CASUAL_ENABLED: a person call scripts nothing it was not given. A phone tree keeps today's rules.
    const casual = casualPersonalCall(this.deps.env, input.call_mode === "phone_tree" ? "phone_tree" : "person");
    const spoken = (casual ? resolveCasualGreeting : resolvePersonalGreeting)(
      onBehalfOf,
      goalOpener ?? (typeof input.greeting === "string" ? input.greeting : null),
      this.deps.env.PERSONAL_PERSONA_NAME,
    );
    if (!spoken.ok) return reject(spoken.message);

    let voicemailBehavior: VoicemailBehavior = "end";
    let voicemailMessage: string | null = null;
    if (input.voicemail && typeof input.voicemail === "object") {
      const voicemail = input.voicemail as { behavior?: unknown; message?: unknown };
      if (voicemail.behavior === "leave_message" || voicemail.behavior === "end") voicemailBehavior = voicemail.behavior;
      else if (voicemail.behavior !== undefined) return reject("Voicemail behavior must be end or leave_message.");
      if (typeof voicemail.message === "string" && voicemail.message.trim()) {
        voicemailMessage = stripRecordingNotice(voicemail.message.trim().slice(0, 500));
      }
    }
    if (input.voicemail_behavior === "leave_message" || input.voicemail_behavior === "end") {
      voicemailBehavior = input.voicemail_behavior;
    } else if (input.voicemail_behavior !== undefined) {
      return reject("Voicemail behavior must be end or leave_message.");
    }
    if (typeof input.voicemail_message === "string" && input.voicemail_message.trim()) {
      voicemailMessage = stripRecordingNotice(input.voicemail_message.trim().slice(0, 500));
    }
    const mode = parseCallMode(input.call_mode);
    if (!mode.ok) return reject(mode.message);
    const callMode = mode.mode;
    // BOB_AMBIENCE_PRESETS_ENABLED: an ambience is checked with the switch on or off, and kept either way.
    const asked = parseAmbience(input.ambience);
    if (!asked.ok) return this.rejectShape(asked.message, "personal", AMBIENCE_INVALID);
    if (callMode === "phone_tree") {
      voicemailBehavior = "end";
      voicemailMessage = null;
    }
    // A casual call with no voicemail_message leaves Bob's own short voicemail.
    if (voicemailBehavior === "leave_message" && !voicemailMessage && !casual) {
      return reject("A voicemail message is required when behavior is leave_message.");
    }
    if (voicemailMessage) {
      const problem = personalVoicemailProblem(voicemailMessage, onBehalfOf, this.deps.env.PERSONAL_PERSONA_NAME, casual);
      if (problem) return reject(problem);
    }
    const vietnameseProblem = vietnameseScriptProblem(this.deps.env, spoken.greeting, voicemailMessage);
    if (vietnameseProblem) return reject(vietnameseProblem);

    if (input.allow_transfer !== undefined && typeof input.allow_transfer !== "boolean") {
      return reject("allow_transfer must be true or false.");
    }
    const allowTransfer = input.allow_transfer === true;

    const duration = parseMaxDuration(input.max_duration_seconds, callMode, this.deps.env);
    if (!duration.ok) return reject(duration.message);
    const maxDuration = duration.seconds;
    const screenerMessage = parseScreenerMessage(input.screener_message);
    if (!screenerMessage.ok) return reject(screenerMessage.message);
    const persona = this.deps.env.PERSONAL_PERSONA_NAME;
    // A screener_message that reads as an introduction is spoken as-is, so it gets the voicemail script's checks.
    // On a casual call every screener_message is spoken as-is.
    if (screenerMessage.message && (casual || screenerMessageIsIntroduction(screenerMessage.message, persona))) {
      const problem = personalScreenerProblem(screenerMessage.message, onBehalfOf, persona, casual);
      if (problem) return reject(problem);
    }
    const vietnameseScreener = vietnamesePersonalScreenerProblem(
      this.deps.env,
      language,
      screenerMessage.message,
      onBehalfOf,
      persona,
      casual,
    );
    if (vietnameseScreener) return reject(vietnameseScreener);

    const timezone =
      typeof input.timezone === "string" && input.timezone.trim()
        ? input.timezone.trim()
        : this.deps.agent.personal.timezoneDefault;
    const override = parseSalesOverride(input.sales_override, input.sales_override_reason);
    if (!override.ok) return reject(override.message);
    const sales = looksLikeSalesPitch(goal, notes);
    const insuranceLanguage = containsPersonalInsuranceLanguage(goal, notes);
    const salesOverrideRule = !override.on
      ? null
      : sales.refused && !sales.overridable
        ? sales.reason
        : insuranceLanguage
          ? INSURANCE_LANGUAGE_REASON
          : sales.refused
            ? sales.reason
            : null;
    const caller = selectCallerId({
      verified: this.deps.env.TWILIO_FROM_NUMBER,
      fallback: this.deps.env.TWILIO_FALLBACK_FROM_NUMBER,
      requireVerified: this.deps.env.REQUIRE_VERIFIED_CALLER_ID,
    });
    let callerOverride: CallerIdOverride = { kind: "default" };
    if (wantsCallerIdOverride(input.from_number)) {
      callerOverride = await this.callerIdOverride(input.from_number);
      // Twilio took a moment to answer, so a repeat of this request may be stored by now.
      const repeat = this.storedRepeat(key);
      if (repeat) return repeat;
    }
    // BOB_AMBIENCE_PRESETS_ENABLED with the room tone, on a person call: no ambience of its own takes the last one kept
    // for this number, or home. Otherwise only its own is kept, and nothing is looked up.
    const presetsApply = this.deps.env.BOB_AMBIENCE_ENABLED && this.deps.env.BOB_AMBIENCE_PRESETS_ENABLED && callMode !== "phone_tree";
    const ambience = chooseAmbience(asked.preset, presetsApply, () => this.deps.store.lastAmbienceTo(phone.phone));
    const id = randomUUID();
    const stamp = now.toISOString();
    const base = {
      id,
      now: stamp,
      name: recipient,
      phone: phone.phone,
      timezone,
      notes,
      consentTimestamp: stamp,
      consentSource: "personal_call",
      consentText: "Personal call placed by an authenticated caller. Not a telemarketing lead.",
      idempotencyKey: key,
      streamToken: null as string | null,
      nationalDnc: "not_applicable",
      callType: "personal" as const,
      recipient,
      onBehalfOf,
      goal,
      authority,
      voice: selected.ok ? voice : null,
      voicemailBehavior,
      voicemailMessage,
      language,
      allowTransfer,
      maxDurationSeconds: maxDuration,
      greeting: spoken.greeting,
      screenerMessage: screenerMessage.message,
      salesOverride: override.on,
      salesOverrideReason: override.reason,
      salesOverrideRule,
      callMode,
      ambience: ambience.kept,
    };

    const refuse = (code: string, message: string): PlaceCallResult => {
      const record = blankCall({
        ...base,
        status: "refused",
        outcome: "refused",
        refusalCode: code,
        error: message,
      });
      this.deps.store.insertCall(record);
      this.deps.store.addEvent(id, "refused", `${code}: ${message}`);
      this.deps.log.info("personal dial refused", { callId: id, code, phone: maskPhone(phone.phone) });
      return { httpStatus: 422, body: publicCall(record, { error: message, code }) };
    };

    const salesText = (reason: string, blockedOverride: boolean) => {
      const text = `${reason} Personal calls are not for sales or lead outreach. Use the lead path with a consent record.`;
      return blockedOverride ? `${text} This rule cannot be overridden.` : text;
    };

    if (!selected.ok) return refuse("VOICE_NOT_ALLOWED", selected.message);
    if (override.on && !this.deps.env.PERSONAL_SALES_OVERRIDE_ENABLED) {
      return refuse("SALES_OVERRIDE_DISABLED", "Personal sales overrides are turned off.");
    }
    if (sales.refused && !sales.overridable) {
      return refuse("SALES_REFUSED", salesText(override.on ? sales.reason : sales.legacyReason, override.on));
    }
    if (override.on && insuranceLanguage) {
      return refuse("SALES_REFUSED", salesText(INSURANCE_LANGUAGE_REASON, true));
    }
    const overrideWindow = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    if (
      callMode === "phone_tree" &&
      this.deps.env.PHONE_TREE_CAP_ENFORCED &&
      this.deps.store.countPhoneTreeSince(overrideWindow) >= PHONE_TREE_DAILY_CAP
    ) {
      return refuse(
        "PHONE_TREE_CAP",
        `The daily phone-tree cap of ${PHONE_TREE_DAILY_CAP} is reached. Wait and try again.`,
      );
    }
    if (override.on && this.deps.store.countSalesOverridesSince(overrideWindow) >= SALES_OVERRIDE_DAILY_CAP) {
      return refuse(
        "SALES_OVERRIDE_CAP",
        `The daily personal sales-override cap of ${SALES_OVERRIDE_DAILY_CAP} is reached. Wait and try again.`,
      );
    }
    if (sales.refused && sales.overridable && !override.on) {
      return refuse("SALES_REFUSED", salesText(sales.legacyReason, false));
    }
    if (!caller.ok) return refuse("CALLER_ID", caller.message);
    const hours = checkCallingHours(now, timezone, this.deps.agent.personal.windows);
    if (hours.code === "INVALID_TIMEZONE") return refuse(hours.code, hours.message);
    if (!hours.ok && this.deps.env.CALLING_HOURS_ENFORCED) return refuse(hours.code ?? "CALLING_HOURS", hours.message);
    const internal = this.deps.store.dncHas(phone.phone);
    if (internal) {
      return refuse(
        "DNC",
        `This number is on the internal do-not-call list (${internal.source}, ${internal.createdAt}).`,
      );
    }
    const hourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    if (this.deps.store.countCallsSince(hourAgo) >= this.deps.agent.maxCallsPerHour) {
      return refuse("RATE_LIMIT", "Hourly call cap reached. Wait and try again.");
    }
    if (this.deps.store.countActiveCalls() >= this.deps.agent.maxConcurrentCalls) {
      return refuse("CONCURRENCY", "Too many calls are already in progress.");
    }
    const active = this.deps.store.findActiveCallTo(phone.phone);
    if (active) {
      return refuse("CALL_IN_PROGRESS", `A call to this number is already ${active.status} (${active.id}).`);
    }
    if (callerOverride.kind === "refused") return refuse(callerOverride.code, callerOverride.message);
    const fromOverride = callerOverride.kind === "override" ? callerOverride : null;

    const streamToken = randomBytes(24).toString("hex");
    const queued = blankCall({
      ...base,
      streamToken,
      status: "queued",
      outcome: null,
      refusalCode: null,
      error: null,
    });
    this.deps.store.insertCall(queued);
    this.deps.store.addEvent(id, "personal_call", goal.slice(0, 180));
    this.deps.store.addEvent(id, "voice_selected", voice);
    if (callMode === "phone_tree") {
      this.deps.store.addEvent(id, "phone_tree", `maxDuration=${maxDuration}`);
    }
    if (override.on) {
      const bypassed = sales.refused ? sales.reason : "none";
      const reasonDetail = (override.reason ?? "").slice(0, 180);
      this.deps.store.addEvent(id, "sales_override", `bypassed=${bypassed}; reason=${reasonDetail}`);
      this.deps.log.info("personal sales override", {
        callId: id,
        rule: bypassed,
        phone: maskPhone(phone.phone),
      });
    }
    if (fromOverride) this.noteCallerIdOverride(id, fromOverride);

    const voiceUrl = `${this.deps.env.PUBLIC_BASE_URL}/twilio/voice?callId=${encodeURIComponent(id)}`;
    const statusUrl = `${this.deps.env.PUBLIC_BASE_URL}/twilio/status`;
    const attempt = async (from: string) =>
      this.deps.telephony.createCall(
        this.outbound({
          to: phone.phone,
          from,
          url: voiceUrl,
          statusCallback: statusUrl,
          timeoutSeconds: this.deps.agent.ringTimeoutSeconds,
          ...(callMode === "phone_tree"
            ? { timeLimit: Math.min(maxDuration + 60, this.deps.env.CALL_HARD_MAX_SECONDS) }
            : {
                // AMD_PERSONAL_FIX_ENABLED: asynchronous AMD that waits for the greeting's end, on an "end" call too.
                machineDetection: machineDetectionMode(
                  voicemailBehavior === "leave_message" || personalAmdFix({ callType: "personal", callMode, recipient }, this.deps.env),
                ),
                ...this.hardTimeLimit(),
              }),
        }),
      );

    // An override dials from its own number only. Only the verified source falls back on 21210.
    let from = fromOverride?.phone ?? caller.choice.from;
    let source: CallerIdSource = fromOverride ? "verified_override" : caller.choice.source;
    try {
      let created: { sid: string };
      try {
        created = await attempt(from);
      } catch (error) {
        if (
          source === "verified" &&
          caller.choice.fallbackFrom &&
          this.deps.env.CALLER_ID_FALLBACK_ON_21210 &&
          isUnverifiedCallerIdError(error)
        ) {
          from = caller.choice.fallbackFrom;
          source = "fallback";
          created = await attempt(from);
        } else {
          throw error;
        }
      }
      const updated = this.deps.store.updateCall(id, {
        status: "dialing",
        fromNumber: from,
        callerIdSource: source,
        twilioCallSid: created.sid,
        streamToken,
        startedAt: new Date().toISOString(),
        nationalDnc: "not_applicable",
        error: source === "fallback" && caller.choice.source === "verified" ? "Dialed from fallback caller ID after Twilio 21210." : null,
      });
      this.deps.store.addEvent(id, "dialing", created.sid);
      this.dialed(updated ?? queued);
      this.deps.log.info("personal dial started", { callId: id, sid: created.sid, phone: maskPhone(phone.phone) });
      // BOB_AMBIENCE_PRESETS_ENABLED: once per call that went out, the background it plays and why.
      if (presetsApply) this.deps.log.info("ambience preset", { callId: id, preset: ambience.preset, source: ambience.source });
      return { httpStatus: 201, body: publicCall(updated ?? queued) };
    } catch (error) {
      const message = this.dialError(error, fromOverride);
      const failed = this.deps.store.updateCall(id, {
        status: "failed",
        outcome: "failed",
        error: message,
        fromNumber: from,
        callerIdSource: source,
        endedAt: new Date().toISOString(),
      });
      this.deps.store.addEvent(id, "failed", message);
      return { httpStatus: 502, body: publicCall(failed ?? queued, { error: message, code: "TWILIO_ERROR" }) };
    }
  }

  voiceTwiml(input: { callId?: string; callSid?: string; answeredBy?: string }): string {
    const call =
      (input.callSid ? this.deps.store.getCallBySid(input.callSid) : null) ??
      (input.callId ? this.deps.store.getCall(input.callId) : null);
    if (!call || !call.streamToken) {
      this.deps.log.warn("voice webhook for unknown call", { callSid: input.callSid, callId: input.callId });
      return hangupTwiml();
    }
    if (call.callMode === "phone_tree") {
      const heard = (input.answeredBy ?? "").trim();
      this.deps.store.updateCall(call.id, {
        status: transition(call.status, "in_progress").status,
        answeredBy: heard || "phone_tree",
        answeredAt: call.answeredAt ?? new Date().toISOString(),
      });
      this.deps.store.addEvent(call.id, "amd_skipped", heard ? `ignored ${heard}` : "answering-machine detection off");
      return streamTwiml({
        url: streamUrl(this.deps.env.PUBLIC_BASE_URL),
        callId: call.id,
        token: call.streamToken,
      });
    }
    const serviced = call.callType === "personal" || call.callType === "client_service";
    const amdPolicy = this.amdPolicy(call);
    const answeredBy = (input.answeredBy ?? "").trim();
    // AMD_PERSONAL_FIX_ENABLED: a personal person call is dialed with asynchronous AMD, so Bob listens from answer.
    if (!answeredBy && (amdPolicy.leaveVoicemail || amdPolicy.personalFix)) {
      this.deps.store.updateCall(call.id, {
        status: transition(call.status, "in_progress").status,
        answeredAt: call.answeredAt ?? new Date().toISOString(),
      });
      this.deps.store.addEvent(
        call.id,
        "amd_listen",
        amdPolicy.personalFix ? PERSONAL_AMD_FIX_LISTEN : "Media stream started at answer, before AMD.",
      );
      this.recordFromAnswer(call.id, "voice_answer");
      return streamTwiml({
        url: streamUrl(this.deps.env.PUBLIC_BASE_URL),
        callId: call.id,
        token: call.streamToken,
        resume: "listen",
      });
    }
    const action = decideAmd(input.answeredBy, amdPolicy);
    const terminal = amdTerminal(input.answeredBy, action);
    // AMD_PERSONAL_FIX_ENABLED: the amd event says why.
    const why = amdPolicy.personalFix ? ` (${personalAmdFixReason(input.answeredBy)})` : "";
    if (action !== "connect" && terminal.status) {
      const moved = transition(call.status, terminal.status);
      const endedAt = new Date().toISOString();
      this.deps.store.addEvent(call.id, "amd", `${input.answeredBy ?? "missing"} -> ${action}${why}`);
      if (action === "voicemail_message") {
        const message =
          serviced && call.voicemailMessage ? call.voicemailMessage : this.deps.agent.amd.voicemailMessage;
        if (!this.deps.env.XAI_API_KEY || !message.trim()) {
          this.deps.log.warn("voicemail skipped because grok is unavailable", { callId: call.id });
          this.deps.store.addEvent(call.id, "grok_unavailable", "Hung up instead of speaking with a non-Grok voice.");
          this.deps.store.updateCall(call.id, {
            status: moved.status,
            outcome: call.outcome ?? terminal.outcome,
            answeredBy: input.answeredBy ?? "unknown",
            answeredAt: call.answeredAt ?? endedAt,
            error: terminal.error,
            endedAt,
            hangupReason: call.hangupReason ?? "system",
            durationSeconds: call.durationSeconds ?? elapsedSeconds(call.answeredAt ?? call.startedAt, endedAt),
          });
          if (serviced) this.recordPersonalResult(call.id, voicemailSummary("end"));
          return hangupTwiml();
        }
        this.deps.store.updateCall(call.id, {
          status: moved.status,
          outcome: "voicemail",
          answeredBy: input.answeredBy ?? "unknown",
          answeredAt: call.answeredAt ?? endedAt,
          error: null,
        });
        this.recordFromAnswer(call.id, answeredBy ? "voice_amd" : "voice_answer");
        return streamTwiml({
          url: streamUrl(this.deps.env.PUBLIC_BASE_URL),
          callId: call.id,
          token: call.streamToken,
          resume: "voicemail",
        });
      }
      this.deps.store.updateCall(call.id, {
        status: moved.status,
        outcome: call.outcome ?? terminal.outcome,
        answeredBy: input.answeredBy ?? "unknown",
        error: terminal.error,
        endedAt,
        hangupReason: call.hangupReason ?? "system",
        durationSeconds: call.durationSeconds ?? elapsedSeconds(call.answeredAt ?? call.startedAt, endedAt),
      });
      if (serviced && terminal.status === "voicemail") {
        this.recordPersonalResult(call.id, voicemailSummary("end"));
      }
      return hangupTwiml();
    }
    this.deps.store.updateCall(call.id, {
      status: transition(call.status, "in_progress").status,
      answeredBy: input.answeredBy ?? "human",
      answeredAt: call.answeredAt ?? new Date().toISOString(),
    });
    this.deps.store.addEvent(call.id, "amd", `${input.answeredBy ?? "human"} -> connect${why}`);
    this.recordFromAnswer(call.id, answeredBy ? "voice_amd" : "voice_answer");
    return streamTwiml({
      url: streamUrl(this.deps.env.PUBLIC_BASE_URL),
      callId: call.id,
      token: call.streamToken,
    });
  }

  amdStatus(input: { callSid?: string; answeredBy?: string }): void {
    if (!input.callSid) return;
    const call = this.deps.store.getCallBySid(input.callSid);
    if (!call) return;
    if (call.callMode === "phone_tree") {
      this.deps.store.addEvent(call.id, "amd_skipped", `${input.answeredBy ?? "missing"} ignored`);
      if (call.status === "voicemail" || call.outcome === "voicemail") this.keepLive(call.id);
      return;
    }
    const answeredValue = (input.answeredBy ?? "").trim().toLowerCase();
    if (call.screenerPhrase && answeredValue !== "fax") {
      this.deps.store.addEvent(call.id, "amd", `${input.answeredBy ?? "missing"} -> screener`);
      if (call.status === "voicemail" || call.outcome === "voicemail") this.keepLive(call.id);
      return;
    }
    const serviced = call.callType === "personal" || call.callType === "client_service";
    const amdPolicy = this.amdPolicy(call);
    const action = decideAsyncAmd(input.answeredBy, amdPolicy);
    const terminal = amdTerminal(input.answeredBy, action);
    const answeredLabel = input.answeredBy ?? "missing";
    if (action !== "connect" && answeredValue !== "fax" && humanWasHeard(call.id)) {
      this.deps.store.addEvent(call.id, "amd", `${answeredLabel} -> live`);
      this.deps.store.updateCall(call.id, {
        status: transition(call.status, "in_progress").status,
        answeredBy: input.answeredBy ?? "human",
        answeredAt: call.answeredAt ?? new Date().toISOString(),
        outcome: null,
        error: null,
      });
      return;
    }
    // AMD_PERSONAL_FIX_ENABLED: the amd event says why. A call kept live above says "-> live", as today.
    const why = amdPolicy.personalFix ? ` (${personalAmdFixReason(input.answeredBy)})` : "";
    this.deps.store.addEvent(call.id, "amd", `${answeredLabel} -> ${action}${why}`);
    if (action === "connect") {
      this.deps.store.updateCall(call.id, {
        status: transition(call.status, "in_progress").status,
        answeredBy: input.answeredBy ?? "human",
        answeredAt: call.answeredAt ?? new Date().toISOString(),
      });
      signalMailbox(call.id, "human");
      return;
    }
    if (action === "voicemail_message") {
      const message = serviced && call.voicemailMessage ? call.voicemailMessage : this.deps.agent.amd.voicemailMessage;
      if (!this.deps.env.XAI_API_KEY || !message.trim()) {
        this.deps.log.warn("voicemail skipped because grok is unavailable", { callId: call.id });
        this.deps.store.addEvent(call.id, "grok_unavailable", "Hung up instead of speaking with a non-Grok voice.");
        this.finishAmd(call, input.answeredBy, terminal, "system");
        if (serviced) this.recordPersonalResult(call.id, voicemailSummary("end"));
        signalMailbox(call.id, "hangup");
        return;
      }
      const moved = transition(call.status, "voicemail");
      this.deps.store.updateCall(call.id, {
        status: moved.status,
        outcome: "voicemail",
        answeredBy: input.answeredBy ?? "unknown",
        answeredAt: call.answeredAt ?? new Date().toISOString(),
        error: null,
      });
      signalMailbox(call.id, answeredValue === "machine_end_beep" ? "voicemail_beep" : "voicemail");
      if (humanWasHeard(call.id)) this.keepLive(call.id);
      return;
    }
    this.finishAmd(call, input.answeredBy, terminal, "system");
    if (serviced && terminal.status === "voicemail") this.recordPersonalResult(call.id, voicemailSummary("end"));
    signalMailbox(call.id, "hangup");
  }

  /**
   * The AMD policy of a call. Personal and client-service calls connect on unknown, and a personal person call gets
   * AMD_PERSONAL_FIX_ENABLED's decisions. A lead call follows the agent's AMD settings.
   */
  private amdPolicy(call: CallRecord): AmdPolicy {
    const serviced = call.callType === "personal" || call.callType === "client_service";
    if (!serviced) return this.deps.agent.amd;
    return {
      leaveVoicemail: this.leavesVoicemail(call),
      unknownPolicy: "connect",
      ...(personalAmdFix(call, this.deps.env) ? { personalFix: true } : {}),
    };
  }

  /** A leave-message call leaves its voicemail_message. A casual personal call with none leaves Bob's own. */
  private leavesVoicemail(call: CallRecord): boolean {
    if (call.voicemailBehavior !== "leave_message") return false;
    if (call.voicemailMessage) return true;
    return call.callType === "personal" && casualPersonalCall(this.deps.env, call.callMode);
  }

  markScreener(callId: string, phrase: string, atMs: number): void {
    const call = this.deps.store.getCall(callId);
    if (!call) return;
    this.deps.store.updateCall(callId, { screenerPhrase: phrase });
    this.deps.store.addEvent(callId, "screener_detected", `phrase=${phrase} ms=${atMs}`);
    if (call.status === "voicemail" || call.outcome === "voicemail") this.keepLive(callId);
  }

  setScreenerResult(callId: string, result: ScreenerResult): void {
    const call = this.deps.store.getCall(callId);
    if (!call) return;
    this.deps.store.updateCall(callId, {
      screenerResult: result,
      outcome: result,
    });
    this.deps.store.addEvent(callId, "screener_result", result);
  }

  keepLive(callId: string): void {
    const call = this.deps.store.getCall(callId);
    if (!call) return;
    if (call.status !== "voicemail" && call.outcome !== "voicemail") return;
    this.deps.store.updateCall(callId, {
      status: "in_progress",
      outcome: null,
      error: null,
      endedAt: null,
      hangupReason: null,
    });
    this.deps.store.addEvent(callId, "amd", KEPT_LIVE);
  }

  private finishAmd(
    call: CallRecord,
    answeredBy: string | undefined,
    terminal: ReturnType<typeof amdTerminal>,
    hangupReason: string,
  ): void {
    const moved = transition(call.status, terminal.status ?? "canceled");
    const endedAt = new Date().toISOString();
    this.deps.store.updateCall(call.id, {
      status: moved.status,
      outcome: call.outcome ?? terminal.outcome,
      answeredBy: answeredBy ?? "unknown",
      error: terminal.error,
      endedAt,
      hangupReason: call.hangupReason ?? hangupReason,
      durationSeconds: call.durationSeconds ?? elapsedSeconds(call.answeredAt ?? call.startedAt, endedAt),
    });
    if (call.twilioCallSid) {
      void this.deps.telephony.hangup(call.twilioCallSid).catch(() => undefined);
    }
    forgetMailbox(call.id);
  }

  statusUpdate(input: {
    callSid?: string;
    callStatus?: string;
    callDuration?: string;
    answeredBy?: string;
  }): void {
    if (!input.callSid || !input.callStatus) return;
    const call = this.deps.store.getCallBySid(input.callSid);
    if (!call) return;
    const mapped = mapTwilioCallStatus(input.callStatus);
    if (!mapped) return;
    const moved = transition(call.status, mapped);
    const duration = input.callDuration ? Number(input.callDuration) : Number.NaN;
    const patch: Parameters<Store["updateCall"]>[1] = {};
    if (moved.changed) patch.status = moved.status;
    if (Number.isFinite(duration)) patch.durationSeconds = duration;
    if (input.answeredBy && !call.answeredBy) patch.answeredBy = input.answeredBy;
    if (call.status === "voicemail" && !call.hangupReason) {
      patch.hangupReason = call.voicemailBehavior === "leave_message" ? "assistant" : "system";
    }
    if (call.status === "voicemail" && call.durationSeconds == null && patch.durationSeconds == null) {
      const elapsed = elapsedSeconds(call.answeredAt ?? call.startedAt, call.endedAt ?? new Date().toISOString());
      if (elapsed != null) patch.durationSeconds = elapsed;
    }
    const terminal = new Set(["completed", "canceled", "failed", "no_answer", "busy", "voicemail", "screened"]);
    if (moved.changed && terminal.has(moved.status)) {
      patch.endedAt = call.endedAt ?? new Date().toISOString();
      if (!call.hangupReason) patch.hangupReason = moved.status === "completed" ? "caller" : "system";
      if (call.transferStatus === "dialing") {
        patch.transferStatus = "no_answer";
        patch.transferDetail = "The call ended before the transfer finished. A callback was booked.";
        if (!call.outcome || call.outcome === "interested") {
          patch.outcome = "callback_booked";
          patch.callbackTime = call.callbackTime ?? "when a person is next available";
          patch.outcomeDetail = patch.transferDetail;
        }
      } else if (!call.outcome) {
        patch.outcome = outcomeForTerminalStatus(moved.status);
      }
    } else if (terminal.has(mapped) && !call.endedAt) {
      // A voicemail drop's status already reads voicemail, so Twilio's status changes nothing above. The call still ended.
      patch.endedAt = new Date().toISOString();
    }
    if ((patch.endedAt || call.endedAt) && call.durationSeconds == null && patch.durationSeconds == null) {
      const elapsed = elapsedSeconds(call.answeredAt ?? call.startedAt, String(patch.endedAt ?? call.endedAt));
      if (elapsed != null) patch.durationSeconds = elapsed;
    }
    if (
      (call.callType === "personal" || call.callType === "client_service") &&
      !call.outcomeSummary &&
      (terminal.has(moved.status) || TERMINAL_STATUSES.has(call.status))
    ) {
      Object.assign(patch, this.personalFallback(call, patch.hangupReason ?? call.hangupReason ?? null, patch.outcome ?? call.outcome));
    }
    if (Object.keys(patch).length) {
      this.deps.store.updateCall(call.id, patch);
      this.deps.store.addEvent(call.id, "twilio_status", `${input.callStatus} -> ${moved.status}`);
    }
    if (mapped === "in_progress") this.recordFromAnswer(call.id, "answered");
  }

  recordOutcome(callId: string, outcome: CallOutcome, detail: string | null, extra?: {
    callbackTime?: string | null;
    productInterest?: string | null;
  }): void {
    const call = this.deps.store.getCall(callId);
    if (!call) return;
    if (call.outcome === "opted_out" && outcome !== "opted_out") return;
    this.deps.store.updateCall(callId, {
      outcome,
      outcomeDetail: detail,
      callbackTime: extra?.callbackTime ?? call.callbackTime,
      productInterest: extra?.productInterest ?? call.productInterest,
    });
    this.deps.store.addEvent(callId, "outcome", `${outcome}${detail ? `: ${detail}` : ""}`);
  }

  optOut(callId: string, reason: string): void {
    const call = this.deps.store.getCall(callId);
    if (!call) return;
    this.deps.store.dncAdd({
      phone: call.phone,
      reason,
      source: "opt_out",
      callId: call.id,
      createdAt: new Date().toISOString(),
    });
    this.deps.store.updateCall(callId, {
      outcome: "opted_out",
      outcomeDetail: reason,
    });
    this.deps.store.addTranscript({
      callId,
      speaker: "system",
      text: `Opt-out recorded: ${reason}`,
      itemId: `opt-out-${reason}`,
      createdAt: new Date().toISOString(),
    });
    this.deps.store.addEvent(callId, "opt_out", reason);
    this.deps.log.info("opt-out recorded", { callId, phone: maskPhone(call.phone) });
  }

  /** force: a hang-up from the portal or the API. It ends a transfer too, and its reason is the one recorded. */
  finish(callId: string, reason: string, options?: { force?: boolean }): void {
    const call = this.deps.store.getCall(callId);
    if (!call) return;
    if (!options?.force && (call.transferStatus === "dialing" || call.transferStatus === "answered")) {
      this.deps.store.addEvent(callId, "stream_stopped", reason);
      return;
    }
    if (
      (reason === "voicemail" || reason === "voicemail_left") &&
      (call.callType === "personal" || call.callType === "client_service") &&
      !call.outcomeSummary
    ) {
      // A phone-tree call's events say whose voicemail it was, and what was pressed or left there.
      const steps = voicemailSteps(this.deps.store.listEvents(call.id));
      this.deps.store.updateCall(call.id, { outcome: "voicemail" });
      this.recordPersonalResult(call.id, voicemailSummary(reason === "voicemail_left" ? "leave_message" : "end", steps));
    }
    if (
      reason !== "voicemail" &&
      reason !== "voicemail_left" &&
      call.answeredBy?.toLowerCase().startsWith("machine") &&
      // A person was heard after the machine result, and the call went live: it is summed up as a live call.
      // The events say so too after a session that stopped has dropped the in-memory mark.
      !humanWasHeard(callId) &&
      !wentLiveAfterMachine(this.deps.store.listEvents(call.id)) &&
      // A screened call's summary comes from personalFallback, which knows about the screener.
      !call.screenerResult &&
      (call.callType === "personal" || call.callType === "client_service") &&
      !call.outcomeSummary &&
      // So does a call that pressed a key at the voicemail for a live person, and went on as a phone tree.
      !voicemailSteps(this.deps.store.listEvents(call.id))?.pressed
    ) {
      const spoke = this.deps.store.listTranscript(call.id).some((line) => line.speaker === "assistant" && line.text.trim());
      this.recordPersonalResult(call.id, voicemailSummary(spoke ? "leave_message" : "end"));
    }
    const fresh = this.deps.store.getCall(callId) ?? call;
    const screenEnd =
      fresh.screenerResult === "screened_no_answer" ||
      fresh.screenerResult === "screened_voicemail" ||
      reason === "screened_no_answer" ||
      reason === "screened_voicemail";
    const screenOutcome: CallOutcome =
      fresh.screenerResult === "screened_voicemail" || reason === "screened_voicemail"
        ? "screened_voicemail"
        : "screened_no_answer";
    const moved = transition(fresh.status, screenEnd ? "screened" : "completed");
    const endedAt = fresh.endedAt ?? new Date().toISOString();
    // Only a call that is still up is forced, so a hangupReason it has came from a status that landed early.
    const party = options?.force ? hangupParty(reason) : fresh.hangupReason ?? hangupParty(reason);
    const personal =
      !screenEnd && (fresh.callType === "personal" || fresh.callType === "client_service")
        ? this.personalFallback(fresh, party, fresh.outcome, reason)
        : {};
    this.deps.store.updateCall(callId, {
      status: moved.ignored && screenEnd ? fresh.status : moved.status,
      outcome: screenEnd ? screenOutcome : personal.outcome ?? fresh.outcome ?? "unknown",
      screenerResult: screenEnd ? screenOutcome : fresh.screenerResult,
      outcomeDetail: personal.outcomeDetail ?? fresh.outcomeDetail,
      outcomeSummary: personal.outcomeSummary ?? fresh.outcomeSummary,
      hangupReason: party,
      endedAt,
      durationSeconds: fresh.durationSeconds ?? elapsedSeconds(fresh.answeredAt ?? fresh.startedAt, endedAt),
      error: fresh.error,
    });
    this.deps.store.addEvent(callId, "hangup", reason);
    forgetMailbox(callId);
    if (call.twilioCallSid) {
      void this.deps.telephony.hangup(call.twilioCallSid).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "hangup failed";
        this.deps.log.warn("twilio hangup failed", { callId, message });
      });
    }
  }

  prepareTransfer(callId: string, args: Record<string, unknown>): TransferDecision {
    const call = this.deps.store.getCall(callId);
    if (!call) {
      return {
        ok: false,
        message: "This call is no longer active. Do not claim a transfer connected. If someone is still on the line, ask for a callback time and call record_callback.",
      };
    }
    if (call.outcome === "opted_out") {
      return { ok: false, message: "This caller opted out. Do not transfer. End the call." };
    }
    if ((call.callType === "personal" || call.callType === "client_service") && !call.allowTransfer) {
      this.deps.store.addEvent(callId, "transfer_blocked", "allow_transfer is false");
      return {
        ok: false,
        message:
          call.callType === "client_service"
            ? "This call cannot be transferred. Ask them to call the caller at (713) 555-0100. Do not transfer."
            : "This personal call cannot be transferred. Finish the task or say you will check with them. Do not transfer.",
      };
    }
    const product = typeof args.product_interest === "string" ? args.product_interest.slice(0, 40) : null;
    if (product) this.deps.store.updateCall(callId, { productInterest: product });
    const blocked = liveTransferBlocked(call);
    if (blocked) {
      this.deps.store.addEvent(callId, "transfer_blocked", blocked);
      return {
        ok: false,
        message:
          "This call cannot be transferred. Do not claim a person is joining. If a person is on the line, offer a callback with record_callback.",
      };
    }
    if (call.transferStatus === "dialing" || call.transferStatus === "answered" || call.transferStatus === "no_answer") {
      return {
        ok: false,
        message:
          "A transfer was already attempted. Do not try again. Book a callback with record_callback if you still need a time.",
      };
    }
    const target = this.deps.env.TRANSFER_TO_NUMBER;
    if (!target) {
      return this.fallbackTransfer(call, "Live transfer is not configured.");
    }
    const hours = checkTransferHours(this.deps.now(), this.deps.agent.transfer.timezone, this.deps.agent.transfer.hours);
    if (!hours.ok) return this.fallbackTransfer(call, hours.message);
    if (!transferCallerId(call.fromNumber)) {
      return this.fallbackTransfer(call, "This call has no verified caller ID to show the agent.");
    }
    if (!call.twilioCallSid) {
      return this.fallbackTransfer(call, "This call has no live Twilio leg.");
    }
    this.deps.store.addEvent(callId, "transfer_accepted", "Lead agreed to a live transfer.");
    if (this.deps.env.HUMAN_STYLE_ENABLED) this.noteTransferBrief(call, args);
    return {
      ok: true,
      announcement: pick(this.deps.env, call.language, stripRecordingNotice(
        call.callType === "client_service"
          ? "Let me connect you with the caller now, one moment."
          : this.deps.agent.transfer.announcement,
      ), vietnameseTransferAnnouncement),
      message: "Connecting.",
    };
  }

  /** HUMAN_STYLE_ENABLED: what the agency line will hear about this caller. The log gets only its length. */
  private noteTransferBrief(call: CallRecord, args: Record<string, unknown>): void {
    const lines = this.deps.store
      .listTranscript(call.id)
      .filter((line) => line.speaker === "lead")
      .map((line) => line.text);
    const brief = buildTransferBrief({ productInterest: args.product_interest, reason: args.reason, lines });
    if (!brief) return;
    const detail = JSON.stringify(brief);
    this.deps.store.addEvent(call.id, "transfer_brief", detail);
    this.deps.log.info("transfer brief", { callId: call.id, briefLength: detail.length });
  }

  /** The brief recorded when this call's transfer was accepted, for the whisper. */
  transferBrief(callId: string): TransferBrief | null {
    const recorded = this.deps.store.listEvents(callId).filter((event) => event.type === "transfer_brief");
    return parseTransferBrief(recorded.at(-1)?.detail ?? null);
  }

  async executeTransfer(callId: string): Promise<{ ok: boolean; message: string }> {
    const call = this.deps.store.getCall(callId);
    if (!call) {
      return { ok: false, message: "This call is no longer active. Ask for a callback time and call record_callback." };
    }
    if (call.outcome === "opted_out") {
      return { ok: false, message: "This caller opted out. Do not transfer. End the call." };
    }
    if (call.transferStatus === "dialing" || call.transferStatus === "answered") {
      return { ok: false, message: "A transfer is already in progress. Stay quiet." };
    }
    const blocked = liveTransferBlocked(call);
    if (blocked) {
      this.deps.store.addEvent(callId, "transfer_blocked", blocked);
      return {
        ok: false,
        message: "This call cannot be transferred. Offer a callback with record_callback if a person is on the line.",
      };
    }
    const target = this.deps.env.TRANSFER_TO_NUMBER;
    if (!target) return this.fallbackTransfer(call, "Live transfer is not configured.");
    const hours = checkTransferHours(this.deps.now(), this.deps.agent.transfer.timezone, this.deps.agent.transfer.hours);
    if (!hours.ok) return this.fallbackTransfer(call, hours.message);
    const callerId = transferCallerId(call.fromNumber);
    if (!callerId || !call.twilioCallSid || !call.streamToken) {
      return this.fallbackTransfer(call, "This call cannot show a verified caller ID to the agent.");
    }
    const actionUrl = `${this.deps.env.PUBLIC_BASE_URL}/twilio/transfer-result?callId=${encodeURIComponent(call.id)}`;
    const whisperUrl = `${this.deps.env.PUBLIC_BASE_URL}/twilio/transfer-whisper?callId=${encodeURIComponent(call.id)}`;
    const twiml = dialTwiml({
      callerId,
      to: target,
      timeoutSeconds: this.deps.agent.transfer.timeoutSeconds,
      actionUrl,
      whisperUrl,
    });
    this.deps.store.updateCall(callId, {
      transferStatus: "dialing",
      transferTo: target,
      transferDetail: "Dialing the agency line.",
      transferAttemptedAt: new Date().toISOString(),
    });
    this.deps.store.addEvent(callId, "transfer_dialing", maskPhone(target));
    try {
      await this.deps.telephony.updateTwiml(call.twilioCallSid, twiml);
      this.deps.log.info("transfer dialing", { callId, to: maskPhone(target) });
      return { ok: true, message: "Dialing." };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Twilio could not update the call.";
      this.deps.log.warn("transfer update failed", { callId, message: maskPhonesIn(message) });
      return this.fallbackTransfer(call, message);
    }
  }

  /**
   * DTMF_OUT_OF_BAND_ENABLED: Twilio plays these menu keys on the call as real digits, then streams the call back to
   * the session that sent them. Only menu keys go into TwiML, never a number such as a claim or a card. Rejects when
   * Twilio would not take it, so the session can send the keys in-band instead.
   */
  async playDigits(callId: string, digits: string): Promise<void> {
    if (!isMenuKeys(digits)) throw new Error("Only menu keys go out as digits.");
    const call = this.deps.store.getCall(callId);
    if (!call?.twilioCallSid || !call.streamToken) throw new Error("This call has no live Twilio leg.");
    const twiml = keysTwiml({
      digits,
      url: streamUrl(this.deps.env.PUBLIC_BASE_URL),
      callId: call.id,
      token: call.streamToken,
    });
    await this.deps.telephony.updateTwiml(call.twilioCallSid, twiml);
  }

  transferWhisperTwiml(callId: string): string {
    const call = this.deps.store.getCall(callId);
    if (!call?.streamToken) return hangupTwiml();
    if (!this.deps.env.XAI_API_KEY) {
      this.deps.log.warn("transfer whisper skipped because grok is unavailable", { callId });
      this.deps.store.addEvent(callId, "grok_unavailable", "Hung up the agent leg instead of speaking with a non-Grok voice.");
      return hangupTwiml();
    }
    if (call.transferStatus === "dialing") {
      this.deps.store.updateCall(callId, {
        transferStatus: "answered",
        transferDetail: "The owner answered. Connecting the caller.",
      });
      this.deps.store.addEvent(callId, "transfer_answered", "Whisper played to the agency line.");
      if (!call.outcome) {
        this.recordOutcome(callId, "interested", "Connected to a person.", {
          productInterest: call.productInterest,
        });
      }
    }
    return whisperTwiml({
      url: streamUrl(this.deps.env.PUBLIC_BASE_URL),
      callId: call.id,
      token: call.streamToken,
    });
  }

  applyDialResult(
    callId: string,
    params: { dialCallStatus?: string; dialBridged?: string; dialCallDuration?: string },
  ): string {
    const call = this.deps.store.getCall(callId);
    if (!call?.streamToken) return hangupTwiml();
    const kind = interpretDialResult(params);
    this.deps.store.addEvent(
      callId,
      "transfer_result",
      `${params.dialCallStatus ?? "missing"} bridged=${params.dialBridged ?? ""}`,
    );
    if (kind === "answered") {
      this.deps.store.updateCall(callId, {
        transferStatus: "answered",
        transferDetail: "The owner answered and the caller was connected.",
      });
      if (!call.outcome) {
        this.recordOutcome(callId, "interested", "Connected to a person.", {
          productInterest: call.productInterest,
        });
      }
      return transferEndedTwiml();
    }
    const detail =
      kind === "busy"
        ? "The agency line was busy. The caller was returned to book a callback."
        : kind === "no_answer"
          ? "The owner did not answer. The caller was returned to book a callback."
          : "The transfer did not connect. The caller was returned to book a callback.";
    this.deps.store.updateCall(callId, {
      transferStatus: "no_answer",
      transferDetail: detail,
    });
    if (call.outcome !== "opted_out" && call.outcome !== "callback_booked") {
      this.recordOutcome(callId, "callback_booked", detail, {
        callbackTime: call.callbackTime ?? "when a person is next available",
        productInterest: call.productInterest,
      });
    }
    if (!this.deps.env.XAI_API_KEY) {
      this.deps.log.warn("transfer fallback skipped because grok is unavailable", { callId });
      this.deps.store.addEvent(callId, "grok_unavailable", "Hung up instead of speaking the transfer fallback with a non-Grok voice.");
      return hangupTwiml();
    }
    return transferFallbackTwiml({
      url: streamUrl(this.deps.env.PUBLIC_BASE_URL),
      callId: call.id,
      token: call.streamToken,
    });
  }

  recordPersonalResult(callId: string, summary: PersonalResult | Record<string, unknown>): void {
    const call = this.deps.store.getCall(callId);
    if (!call || (call.callType !== "personal" && call.callType !== "client_service")) return;
    if (call.outcome === "opted_out") return;
    const parsed = "bookedTime" in summary ? (summary as PersonalResult) : personalResultFromArgs(summary);
    const keepOutcome =
      call.outcome === "voicemail" ||
      call.outcome === "no_answer" ||
      call.outcome === "busy" ||
      call.outcome === "failed" ||
      call.outcome === "refused" ||
      call.outcome === "screened_no_answer" ||
      call.outcome === "screened_voicemail";
    this.deps.store.updateCall(callId, {
      outcomeSummary: JSON.stringify(parsed),
      outcome: keepOutcome ? call.outcome : parsed.result,
      outcomeDetail: parsed.summary,
    });
    // BOB_BARGE_FIX_GOALS (call a65681ba: achieved twice, once per goodbye): a live personal person call logs each
    // outcome once. The row above still takes the latest summary.
    const once = bargeFixParts(this.deps.env)?.goals === true && call.callType === "personal" && call.callMode !== "phone_tree";
    if (once && this.deps.store.listEvents(callId).some((event) => event.type === "personal_result" && event.detail === parsed.result)) return;
    this.deps.store.addEvent(callId, "personal_result", parsed.result);
  }

  /**
   * The portal passes "portal_hangup", so the call records that the owner hung up. Every other caller is the API's "hangup_requested".
   * A call with no endedAt is still up whatever its status says: a voicemail drop's already reads voicemail.
   */
  hangupCall(
    callId: string,
    reason: "hangup_requested" | "portal_hangup" = "hangup_requested",
  ): { httpStatus: number; body: CallBody | { error: string; code: string } } {
    const call = this.deps.store.getCall(callId);
    if (!call) return { httpStatus: 404, body: { error: "No call with that id.", code: "NOT_FOUND" } };
    if (call.endedAt) {
      return { httpStatus: 409, body: publicCall(call, { error: "That call already ended.", code: "CALL_ENDED" }) };
    }
    endLiveSession(callId, reason);
    // The voicemail line is written when it starts, so the usual summary would say the message was left.
    const fresh = this.deps.store.getCall(callId) ?? call;
    const screened = fresh.screenerResult === "screened_voicemail";
    if (fresh.status === "voicemail" || screened) {
      this.recordPersonalResult(callId, voicemailCutShortSummary(hangupParty(reason), screened));
    }
    this.finish(callId, reason, { force: true });
    const updated = this.deps.store.getCall(callId) ?? call;
    return { httpStatus: 200, body: publicCall(updated) };
  }

  async waitForCall(callId: string, maxWaitSeconds: number): Promise<{ timedOut: boolean; call: CallRecord | null }> {
    const cap = Math.min(300, Math.max(0, Math.floor(maxWaitSeconds)));
    const deadline = Date.now() + cap * 1000;
    for (;;) {
      const call = this.deps.store.getCall(callId);
      if (!call) return { timedOut: false, call: null };
      if (TERMINAL_STATUSES.has(call.status)) return { timedOut: false, call };
      if (Date.now() >= deadline) return { timedOut: true, call };
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  publicBody(call: CallRecord): CallBody {
    return publicCall(call);
  }

  detailBody(call: CallRecord) {
    return detailCall(call, this.deps.store);
  }

  recordingUpdate(input: {
    callSid?: string;
    recordingSid?: string;
    recordingStatus?: string;
    recordingDuration?: string;
    recordingChannels?: string;
  }): void {
    if (!input.callSid) return;
    const call = this.deps.store.getCallBySid(input.callSid);
    if (!call) return;
    const sid = input.recordingSid && isRecordingSid(input.recordingSid) ? input.recordingSid : null;
    const status = recordingStatus(input.recordingStatus);
    if (!sid || !status) return;
    const duration = Number.parseInt(input.recordingDuration ?? "", 10);
    const url = canonicalRecordingUrl(this.deps.env.TWILIO_ACCOUNT_SID, sid);
    this.deps.store.updateCall(call.id, {
      recordingSid: sid,
      recordingUrl: url,
      recordingStatus: status,
      recordingDurationSeconds: Number.isFinite(duration) ? duration : call.recordingDurationSeconds,
    });
    const channels = (input.recordingChannels ?? "").trim();
    this.deps.store.addEvent(
      call.id,
      "recording",
      `${status} sid=${sid} duration=${Number.isFinite(duration) ? duration : ""}${channels ? ` channels=${channels}` : ""}`,
    );
  }

  issueRecordingLink(callId: string): {
    ok: boolean;
    body: {
      id?: string;
      recording?: CallBody["recording"];
      downloadUrl?: string | null;
      expiresAt?: string | null;
      error?: string;
      code?: string;
    };
  } {
    const call = this.deps.store.getCall(callId);
    if (!call) return { ok: false, body: { error: "No call with that id.", code: "NOT_FOUND" } };
    const recording = publicCall(call).recording;
    if (!call.recordingSid || call.recordingStatus !== "completed") {
      return {
        ok: false,
        body: {
          id: call.id,
          recording,
          downloadUrl: null,
          expiresAt: null,
          error: "The recording is not ready.",
          code: "RECORDING_NOT_READY",
        },
      };
    }
    const token = randomBytes(24).toString("hex");
    const expiresAt = new Date(Date.now() + RECORDING_LINK_TTL_MS).toISOString();
    this.deps.store.updateCall(call.id, {
      recordingAccessToken: token,
      recordingAccessExpiresAt: expiresAt,
    });
    const downloadUrl = `${this.deps.env.PUBLIC_BASE_URL}/recordings/${call.id}.mp3?access=${token}`;
    return { ok: true, body: { id: call.id, recording, downloadUrl, expiresAt } };
  }

  private outbound(request: CreateCallRequest): CreateCallRequest {
    const recorded = this.withRecording(request);
    if (request.machineDetection !== "DetectMessageEnd") return recorded;
    return {
      ...recorded,
      asyncAmd: true,
      asyncAmdStatusCallback: `${this.deps.env.PUBLIC_BASE_URL}/twilio/amd`,
      machineDetectionTimeout: AMD_DETECTION_TIMEOUT_SECONDS,
      machineDetectionSpeechThreshold: AMD_SPEECH_THRESHOLD_MS,
      machineDetectionSpeechEndThreshold: AMD_SPEECH_END_THRESHOLD_MS,
      machineDetectionSilenceTimeout: AMD_SILENCE_TIMEOUT_MS,
    };
  }

  /** With the length caps off, Twilio also ends the call at CALL_HARD_MAX_SECONDS, so a stuck session still ends. */
  private hardTimeLimit(): { timeLimit?: number } {
    return this.deps.env.CALL_LENGTH_CAPS_ENFORCED ? {} : { timeLimit: this.deps.env.CALL_HARD_MAX_SECONDS };
  }

  private withRecording(request: CreateCallRequest): CreateCallRequest {
    if (!this.deps.env.RECORD_CALLS) return request;
    // Record=true starts once a synchronous AMD verdict is in. A call with AMD records from answer (recordFromAnswer).
    if (this.deps.env.RECORD_FROM_ANSWER_ENABLED && request.machineDetection) return request;
    return {
      ...request,
      record: true,
      recordingChannels: "dual",
      recordingStatusCallback: `${this.deps.env.PUBLIC_BASE_URL}/twilio/recording`,
    };
  }

  /**
   * RECORD_FROM_ANSWER_ENABLED: a call with AMD starts its dual-channel recording through Twilio's call recordings API
   * once it is answered, so the file holds the audio AMD judges, even on a call AMD then hangs up on. Twilio's answered
   * status comes before a synchronous verdict. The /twilio/voice request of a call that stays up starts it too, in case
   * that status was lost. One recording per call: a refused start lets the next of these try again. Nothing stops it.
   * It ends with the call, so a voicemail is recorded to its last word.
   */
  private recordFromAnswer(callId: string, source: "answered" | "voice_answer" | "voice_amd"): void {
    if (!this.deps.env.RECORD_CALLS || !this.deps.env.RECORD_FROM_ANSWER_ENABLED) return;
    const call = this.deps.store.getCall(callId);
    // A phone tree has no AMD, so Record=true on its dial already starts at answer.
    if (!call?.twilioCallSid || call.callMode === "phone_tree" || call.endedAt) return;
    const last = this.deps.store
      .listEvents(callId)
      .filter((event) => event.type === "recording_start" || event.type === "recording_start_failed")
      .at(-1);
    if (last?.type === "recording_start") return;
    this.deps.store.addEvent(callId, "recording_start", `source=${source} channels=dual`);
    void this.deps.telephony
      .startRecording(call.twilioCallSid, {
        recordingChannels: "dual",
        recordingStatusCallback: `${this.deps.env.PUBLIC_BASE_URL}/twilio/recording`,
      })
      .then(
        (recording) => this.deps.log.info("recording started at answer", { callId, recordingSid: recording.sid, source }),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : "recording start failed";
          this.deps.log.warn("recording start failed", { callId, source, message });
          this.deps.store.addEvent(callId, "recording_start_failed", `source=${source} ${message}`.slice(0, 300));
        },
      )
      .catch(() => undefined);
  }

  private fallbackTransfer(call: CallRecord, detail: string): TransferDecision {
    const message = `A person is not available for a live transfer (${detail}). Ask for the best day and time for a licensed agent to call back, then call record_callback. Do not say you are connecting them now.`;
    this.deps.store.updateCall(call.id, {
      transferStatus: "fallback_callback",
      transferTo: this.deps.env.TRANSFER_TO_NUMBER || null,
      transferDetail: detail,
      transferAttemptedAt: call.transferAttemptedAt ?? new Date().toISOString(),
    });
    this.deps.store.addEvent(call.id, "transfer_fallback", detail);
    if (call.outcome !== "opted_out" && call.outcome !== "callback_booked") {
      this.recordOutcome(call.id, "callback_booked", detail, {
        callbackTime: call.callbackTime ?? "when a person is next available",
        productInterest: call.productInterest,
      });
    }
    return { ok: false, message };
  }

  private personalFallback(
    call: CallRecord,
    hangupReason: string | null,
    outcome: CallRecord["outcome"],
    rawReason?: string,
  ): { outcome?: CallRecord["outcome"]; outcomeDetail?: string | null; outcomeSummary?: string } {
    if ((call.callType !== "personal" && call.callType !== "client_service") || call.outcomeSummary) return {};
    const transcript = this.deps.store.listTranscript(call.id);
    const lines = transcript.map((line) => ({ speaker: line.speaker, text: line.text }));
    const screened = [outcome, call.screenerResult].find((value) => value === "screened_voicemail" || value === "screened_no_answer");
    const summary =
      screened === "screened_voicemail"
        ? screenedVoicemailSummary(transcript.some((line) => line.speaker === "assistant" && line.itemId === "voicemail"))
        : screened === "screened_no_answer"
          ? screenedNoAnswerSummary({
              spoke: lines.some((line) => line.speaker === "assistant" && line.text.trim()),
              gaveReason: Boolean(call.screenerMessage),
            })
          : fallbackPersonalSummary({
              goal: call.goal,
              // BOB_CALL_FIXES_ENABLED: a dead recording's hangup says what happened, as no_reply's does.
              hangupReason: rawReason === "no_reply" || rawReason === "dead_recording" ? rawReason : hangupReason,
              callType: call.callType === "client_service" ? "client_service" : "personal",
              onBehalfOf: call.onBehalfOf,
              lines,
              voicemail: voicemailSteps(this.deps.store.listEvents(call.id)),
            });
    const replaceOutcome = !outcome || outcome === "unknown";
    return {
      outcomeSummary: JSON.stringify(summary),
      ...(replaceOutcome ? { outcome: summary.result, outcomeDetail: summary.summary } : {}),
    };
  }

  /**
   * from_number on one call: the normal caller ID path, an override Twilio confirmed, or a refusal.
   * It is resolved before the refusal checks, so its Twilio lookup adds no wait between those checks
   * and the insert, and its refusal is returned after them, so every existing refusal still comes first.
   */
  private callerIdOverride(raw: unknown): Promise<CallerIdOverride> {
    return resolveCallerIdOverride(raw, {
      defaultFrom: this.deps.env.TWILIO_FROM_NUMBER,
      allowed: allowedCallerIds(this.deps.env),
      lookup: this.lookupCallerId,
      log: this.deps.log,
    });
  }

  /** The stored call for an idempotency key, returned the way a repeat request gets it. */
  private storedRepeat(key: string | null | undefined): PlaceCallResult | null {
    const existing = key ? this.deps.store.getCallByIdempotency(key) : null;
    if (!existing) return null;
    return { httpStatus: existing.status === "refused" ? 422 : 200, body: publicCall(existing) };
  }

  /** The error stored when Twilio does not place a call. */
  private dialError(error: unknown, override: { phone: string } | null): string {
    if (override) return callerIdOverrideFailed(override.phone, error);
    return error instanceof Error ? error.message : "Twilio rejected the call.";
  }

  /** The event and the log give the override number masked, and where Twilio lists it. */
  private noteCallerIdOverride(callId: string, override: { phone: string; listedAs: CallerIdListing }): void {
    const from = maskPhone(override.phone);
    this.deps.store.addEvent(callId, "caller_id_override", `${from} ${override.listedAs}`);
    this.deps.log.info("caller ID override", { callId, from, listedAs: override.listedAs });
  }

  private rejectShape(message: string, type: CallType = "lead", code = "BAD_REQUEST"): PlaceCallResult {
    return {
      httpStatus: 400,
      body: {
        id: "",
        status: "failed",
        outcome: null,
        phone: "",
        leadName: "",
        fromNumber: null,
        callerIdSource: null,
        twilioCallSid: null,
        durationSeconds: null,
        hangupReason: null,
        recording: { sid: null, durationSeconds: null, status: null },
        screener: null,
        callbackTime: null,
        productInterest: null,
        answeredBy: null,
        refusalCode: code,
        error: message,
        transferStatus: null,
        transferTo: null,
        transferDetail: null,
        type,
        voice: null,
        outcomeSummary: null,
        salesOverride: null,
        callMode: null,
        createdAt: this.deps.now().toISOString(),
        code,
      },
    };
  }
}
