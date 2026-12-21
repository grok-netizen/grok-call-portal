import type { WebSocket } from "ws";
import type { AgentConfig, AppEnv } from "../config.js";
import { bargeFixParts, firstTurnFixConfig, naturalTurnsConfig, voiceKind } from "../config.js";
import type { CallRecord, Store } from "../db.js";
import { tokensMatch } from "../http/auth.js";
import { KEYS_RESUME } from "../http/twiml.js";
import { socketCloseReason, type Logger } from "../logger.js";
import type { CallService } from "../calls/service.js";
import {
  agentForPersonalCall,
  callsThemself,
  casualFirstName,
  casualOpener,
  casualPersonalCall,
  casualVoicemailBlock,
  casualVoicemailSample,
  honestIfAsked,
  isVoiceName,
  languageHint,
  NEUTRAL_SYSTEM_LINE,
  noSelfIntroApplies,
  OWNER_CLONE_HONEST,
  OWNER_CLONE_SYSTEM_LINE,
  personalToolDefinitions,
  goalCompletionApplies,
  jokePivotApplies,
  personalTreeFixApplies,
  personalTaskSpec,
  sanitizePersonalName,
  skipsFormalVoicemail,
} from "../calls/personal.js";
import { personalAmdFix } from "../calls/amd.js";
import { stripRecordingNotice } from "../calls/recording.js";
import {
  stripVietnameseNotice,
  VIETNAMESE_LANGUAGE_HINT,
  vietnameseGuards,
  vietnameseLines,
  vietnameseLiveAgent,
} from "../calls/vietnamese.js";
import { DURATION_DEFAULT_SECONDS } from "../calls/personal.js";
import { briefedWhisperScript, WHISPER_BRIEF_NOTE, whisperScript, type TransferBrief } from "../calls/transfer.js";
import type { PortalHub } from "../portal/bridge.js";
import type { CallControl, TakeoverBoard } from "../portal/takeover.js";
import type { SoundboardBoard } from "../soundboard/board.js";
import { withAgencyHonesty } from "../calls/honesty.js";
import { humanBlock, type HumanRegister } from "./bob-human.js";
import type { GroundingSource } from "./grounding-guard.js";
import { callKeyterms } from "./keyterms.js";
import { keepChattingGoal } from "./keep-chatting.js";
import type { HumanClipBank } from "./human-audio.js";
import { ATTITUDE_BLOCK, attitudeBlock } from "./attitude.js";
import { bobStyleFor } from "./bob-style.js";
import { PERSONALITY_BLOCK } from "./personality.js";
import { registerLiveSession, unregisterLiveSession } from "./live-sessions.js";
import { VoiceSession, type CasualCall, type JsonSocket } from "./session.js";
import { fitGreetingToClock, localClock } from "./natural.js";
import { spokenOpening } from "./protocol.js";
import { ownerLeadReason, ownerVoiceOpener } from "./owner-voice-opener.js";
import type { OpenerCache, OpenerRequest } from "./fast-opener.js";
import { casualScreenerLine, SCREENER_WAIT_MS } from "./screener.js";
import { vietnameseCasualScreenerLine } from "./screener-vi.js";
import { streamAmbience } from "./ambience-presets.js";
import {
  bargeFixPromptBlock,
  bargeGoalParts,
  requiredPhrase,
  templatedOpener,
  type BargeFixSession,
  type OpenerSkip,
} from "./barge-fix.js";

export function streamMaxSeconds(input: {
  resume?: string;
  callType: string;
  maxDurationSeconds: number | null;
  leadDefault: number;
}): number {
  if (input.resume === "whisper") return 45;
  if (input.resume === "voicemail") return 120;
  if (input.maxDurationSeconds != null) return input.maxDurationSeconds;
  if (input.callType === "personal" || input.callType === "client_service") return DURATION_DEFAULT_SECONDS;
  return input.leadDefault;
}

/** A call placed in English, or with no language, which the owner's calls are unless he says otherwise. */
export function englishCall(language: string | null | undefined): boolean {
  const said = (language ?? "").trim();
  return !said || /^(?:en(?:[-_][a-z]{2})?|english|american english|us english)$/i.test(said);
}

/**
 * BOB_HUMAN_ENABLED: which rules a call gets. Personal and errand calls get all five ("personal"); lead,
 * client-service, and phone-tree calls get the filler and the rhythm, in professional words ("professional"). Null when
 * the switch is off, and on a call placed in another language, Vietnamese in any spelling or any other: the clips and
 * the rules are English. (languageHint gives "en" for a language it does not know, so it cannot tell.)
 */
export function humanRegisterFor(call: Pick<CallRecord, "callType" | "callMode" | "language">, env: AppEnv): HumanRegister | null {
  if (!env.BOB_HUMAN_ENABLED || !englishCall(call.language)) return null;
  return call.callType === "personal" && call.callMode !== "phone_tree" ? "personal" : "professional";
}

/**
 * BOB_GROUNDING_GUARD_ENABLED, with BOB_HUMAN_ENABLED (calls 98e3eba5 and 21890b17): what a live personal person call gives
 * Bob to say, for the guard that stops a made-up detail. Null when either switch is off, on a phone tree, a lead or
 * client-service call, a call in another language (no personal register), and a voicemail or the whisper.
 */
export function groundingGuardFor(call: CallRecord, env: AppEnv, register: HumanRegister | null): GroundingSource | null {
  if (!env.BOB_GROUNDING_GUARD_ENABLED || register !== "personal") return null;
  if (call.callType !== "personal" || call.callMode === "phone_tree") return null;
  return {
    principal: sanitizePersonalName(call.onBehalfOf ?? "The owner") || "The owner",
    persona: env.PERSONAL_PERSONA_NAME,
    recipient: call.recipient ?? call.leadName,
    goal: call.goal,
    authority: call.authority,
    notes: call.notes,
    callerIds: [call.fromNumber, env.TWILIO_FROM_NUMBER, env.TWILIO_FALLBACK_FROM_NUMBER],
  };
}

/** BOB_HUMAN_ENABLED: the clips a call may play, to render while it rings: its voice, English, and its register. */
export function humanClipsForCall(call: CallRecord, agent: AgentConfig, env: AppEnv): { voice: string; register: HumanRegister } | null {
  const register = humanRegisterFor(call, env);
  if (!register) return null;
  return { voice: call.voice && isVoiceName(call.voice) ? call.voice : agent.voice, register };
}

export function agentForLiveStream(input: {
  call: CallRecord;
  agent: AgentConfig;
  env: AppEnv;
  resume?: string;
  /** The whisper's transfer brief. Used only when HUMAN_STYLE_ENABLED is on. */
  brief?: TransferBrief | null;
}): AgentConfig {
  const personal = input.call.callType === "personal";
  const clientService = input.call.callType === "client_service";
  const voicemail = input.resume === "voicemail";
  const whisper = input.resume === "whisper";
  const scripted = voicemail || whisper;
  const baseAgent = clientService
    ? agentForPersonalCall(input.call, input.agent, input.env)
    : personal
      ? agentForPersonalCall(input.call, input.agent, input.env, { voicemail })
      : {
          ...input.agent,
          disclosure: input.call.greeting?.trim() || input.agent.disclosure,
        };
  const selectedVoice = input.call.voice && isVoiceName(input.call.voice) ? input.call.voice : input.agent.voice;
  const voiced = { ...baseAgent, voice: selectedVoice };
  // A personal call is the same persona on every voice, so its scripted sessions get no voice note.
  const kind = personal ? null : voiceKind(selectedVoice);
  const identityNote =
    kind === "owner_clone"
      ? ` ${OWNER_CLONE_SYSTEM_LINE}`
      : kind === "neutral"
        ? ` ${NEUTRAL_SYSTEM_LINE}`
        : "";
  // BOB_STYLE_V2_ENABLED on a casual call: a voicemail_message that calls Bob an assistant is not spoken either.
  if (voicemail && personal && (placedCasualVoicemail(input.call) || skipsFormalVoicemail(input.call, input.env))) {
    // PERSONAL_CASUAL_ENABLED with no voicemail_message: no script, and never the lead voicemail. Bob leaves his own,
    // even if the switch was turned off after the call was placed.
    const persona = input.env.PERSONAL_PERSONA_NAME;
    const behalf = input.call.onBehalfOf ?? "The owner";
    const sample = input.env.BOB_STYLE_V2_ENABLED
      ? casualVoicemailSample({
          recipient: input.call.recipient ?? input.call.leadName,
          persona,
          onBehalfOf: behalf,
          ...(namesPrincipalInVoicemail(input.call, input.env) ? { namePrincipal: true } : {}),
        })
      : null;
    return {
      ...voiced,
      disclosure: "",
      instructions: `${baseAgent.instructions}\n\n${casualVoicemailBlock(behalf, sample, persona)}`,
    };
  }
  if (scripted) {
    const brief = whisper && input.env.HUMAN_STYLE_ENABLED ? (input.brief ?? null) : null;
    const script = whisper
      ? brief
        ? briefedWhisperScript(input.call.leadName, input.call.phone, brief)
        : whisperScript(input.call.leadName, input.call.phone)
      : (input.call.voicemailMessage ?? input.agent.amd.voicemailMessage).trim();
    return {
      ...voiced,
      disclosure: stripVietnameseNotice(input.env, stripRecordingNotice(script, input.env.RECORDING_NOTICE)),
      instructions: whisper
        ? `You are telling the person who answered a transfer who is waiting. The scripted line is spoken for you. Do not add anything and do not claim to be human.${identityNote}${brief ? ` ${WHISPER_BRIEF_NOTE}` : ""}`
        : `You are leaving a voicemail. The scripted message is spoken for you. Do not add anything, do not ask a question, and do not claim to be human.${identityNote}`,
    };
  }
  const live = {
    ...voiced,
    // Always on (call 6d17ce18): a personal prompt has the honesty rule in its hard rules, and a lead or client-service
    // prompt gets it as a block of its own, after its own rules.
    instructions: personal ? voiced.instructions : withAgencyHonesty(voiced.instructions),
    disclosure: stripRecordingNotice(voiced.disclosure, input.env.RECORDING_NOTICE),
    // BOB_STYLE_V2_ENABLED: the style block, said last in the live prompt only.
    ...(input.env.BOB_STYLE_V2_ENABLED ? { styleBlock: bobStyleFor(input) } : {}),
    // BOB_PERSONALITY_MIRROR_ENABLED: on a personal call, the personality block, after the style block.
    ...(input.env.BOB_PERSONALITY_MIRROR_ENABLED && personal ? { personalityBlock: PERSONALITY_BLOCK } : {}),
    // BOB_ATTITUDE_ENABLED: on a personal call, the attitude block. A phone tree is a business line: none.
    // ATTITUDE_JOKE_PIVOT_ENABLED: its comeback pivots back to the goal, and a joke never ends the call.
    ...(input.env.BOB_ATTITUDE_ENABLED && personal && input.call.callMode !== "phone_tree" ? { attitudeBlock: attitudeFor(input.call, input.env) } : {}),
    // BOB_HUMAN_ENABLED: the human block, last of all, in the call's register.
    ...humanBlockFor(input),
    // VOICE_KEYTERMS_ENABLED (follow-up 9b): the static key terms, then the call's own names.
    ...(input.env.VOICE_KEYTERMS_ENABLED ? { keyterms: keytermsForCall(input.call, input.agent, voiced.keyterms) } : {}),
    // VOICE_REASONING_ROLEPLAY=high (follow-up 9c): reasoning on a personal call in person mode only.
    ...(reasoningForCall(input.call, input.env) === "high" ? { reasoningEffort: "high" as const } : {}),
  };
  return vietnameseLiveAgent(live, input);
}

/**
 * GOAL_COMPLETION_ENABLED (Bob fixes, part 3, call 98e3eba5): Bob's own casual voicemail says "Hit Alex back", never an
 * unnamed him, on a personal person call that is not to the person it is for.
 */
function namesPrincipalInVoicemail(call: CallRecord, env: AppEnv): boolean {
  const name = sanitizePersonalName(call.onBehalfOf ?? "The owner") || "The owner";
  return goalCompletionApplies(call, env) && !callsThemself(call.recipient ?? call.leadName, name);
}

/** BOB_ATTITUDE_ENABLED's block on a personal call, with ATTITUDE_JOKE_PIVOT_ENABLED's pivot when that is on too. */
function attitudeFor(call: CallRecord, env: AppEnv): string {
  if (!jokePivotApplies(call, env)) return ATTITUDE_BLOCK;
  const name = sanitizePersonalName(call.onBehalfOf ?? "The owner") || "The owner";
  return attitudeBlock({ jokePivot: { name, selfCall: callsThemself(call.recipient ?? call.leadName, name) } });
}

/**
 * VOICE_KEYTERMS_ENABLED: the static list from config/agent.json, then whom the call is to, whom it calls for, the call's
 * own terms today (a client-service call's insureds), and the names in its goal and notes.
 */
export function keytermsForCall(call: CallRecord, agent: AgentConfig, own: readonly string[]): string[] {
  const personal = call.callType === "personal";
  return callKeyterms({
    base: agent.keyterms,
    callee: call.recipient ?? call.leadName,
    caller: personal ? call.onBehalfOf : null,
    extra: own,
    goal: call.goal,
    notes: call.notes,
  });
}

/**
 * VOICE_REASONING_ROLEPLAY: "high" on a personal call in person mode, where Bob chats and role-plays, and "none" on every
 * other call: lead, client-service, and phone tree. Unset, it is "none" everywhere, as today.
 */
export function reasoningForCall(call: Pick<CallRecord, "callType" | "callMode">, env: Pick<AppEnv, "VOICE_REASONING_ROLEPLAY">): "none" | "high" {
  return env.VOICE_REASONING_ROLEPLAY === "high" && call.callType === "personal" && call.callMode !== "phone_tree" ? "high" : "none";
}

function humanBlockFor(input: { call: CallRecord; agent: AgentConfig; env: AppEnv }): { humanBlock?: string; promptTrim?: boolean } {
  const register = humanRegisterFor(input.call, input.env);
  if (!register) return {};
  const hiddenContext = register === "personal" && input.env.HIDDEN_CONTEXT_GUARD_ENABLED;
  // Follow-up 8a: a personal call whose goal or notes ask Bob to keep the conversation going says so in its block.
  const keepChatting = register === "personal" ? keepChattingGoal(input.call.goal, input.call.notes) : null;
  // Follow-up 9d: the old-model workaround lines go with the human block.
  return {
    humanBlock: humanBlock(register, { hiddenContext, personalOrLead: asksPlainQuestions(input.call), keepChatting }),
    promptTrim: true,
  };
}

/** BOB_HUMAN_ENABLED, item 3 (call 0a48344e): personal and lead calls ask their questions as plain sentences. */
function asksPlainQuestions(call: Pick<CallRecord, "callType">): boolean {
  return call.callType === "personal" || call.callType === "lead";
}

/**
 * Only a casual call (PERSONAL_CASUAL_ENABLED) can be placed with leave_message and no voicemail_message, so it stays
 * casual even if the switch is turned off before its stream starts.
 */
function placedCasualVoicemail(call: Pick<CallRecord, "callMode" | "voicemailBehavior" | "voicemailMessage">): boolean {
  return call.callMode !== "phone_tree" && call.voicemailBehavior === "leave_message" && !call.voicemailMessage?.trim();
}

/**
 * DTMF_OUT_OF_BAND_ENABLED: a phone-tree session that can send keys with `<Play digits>`, and the stream it is on.
 * Twilio ends that stream to play the keys, and the stream it opens next, with resume=keys, takes the session over
 * with what the first stream held for it: the portal attach, the Take over control, and the live-session entry.
 */
interface KeysHandoff {
  session: VoiceSession;
  /** The stream the session is on. Null between Twilio ending one and opening the next. */
  socket: WebSocket | null;
  /** Lets go of the portal attach, the Take over control, and the live-session entry. */
  release: () => void;
}

/** Sessions waiting for the stream Twilio opens after their keys, by call. */
const keysHandoffs = new Map<string, KeysHandoff>();

interface TwilioStart {
  event?: string;
  start?: {
    streamSid?: string;
    customParameters?: Record<string, string>;
  };
}

export function attachTwilioStream(
  socket: WebSocket,
  deps: {
    store: Store;
    service: CallService;
    agent: AgentConfig;
    env: AppEnv;
    log: Logger;
    openXai: (url: string) => JsonSocket;
    portal?: PortalHub;
    takeover?: TakeoverBoard;
    /** Set only when PORTAL_SOUNDBOARD_ENABLED is on. */
    soundboard?: SoundboardBoard | null;
    /** FAST_OPENER_ENABLED: openers rendered at dial time. */
    openers?: OpenerCache | null;
    /** BOB_HUMAN_ENABLED: the backchannels and fillers, in each call's voice. */
    humanClips?: HumanClipBank | null;
  },
): void {
  let session: VoiceSession | null = null;
  let attachedCallId: string | null = null;
  let streamCallId = "";
  let registeredControl: { callId: string; control: CallControl } | null = null;
  let registeredSession: { callId: string; end: (reason: string) => void } | null = null;
  /** DTMF_OUT_OF_BAND_ENABLED on a phone-tree call: this stream's session, which may go on to a later stream. */
  let handoff: KeysHandoff | null = null;

  const releaseStream = () => {
    if (registeredControl && deps.takeover) {
      deps.takeover.unregister(registeredControl.callId, registeredControl.control);
      registeredControl = null;
    }
    if (registeredSession) {
      unregisterLiveSession(registeredSession.callId, registeredSession.end);
      registeredSession = null;
    }
    if (attachedCallId && deps.portal) {
      deps.portal.detach(attachedCallId);
      attachedCallId = null;
    }
  };

  socket.on("message", (data) => {
    const raw = typeof data === "string" ? data : data.toString();
    let message: TwilioStart;
    try {
      message = JSON.parse(raw) as TwilioStart;
    } catch {
      return;
    }
    if (!session && message.event === "start") {
      const params = message.start?.customParameters ?? {};
      const callId = params.callId ?? "";
      streamCallId = callId;
      const token = params.token ?? "";
      const call = callId ? deps.store.getCall(callId) : null;
      if (!call?.streamToken || !tokensMatch(call.streamToken, token)) {
        deps.log.warn("rejected media stream", { callId: callId || "missing" });
        socket.close(1008, "unauthorized");
        return;
      }
      if (params.resume === KEYS_RESUME) {
        // Twilio played a phone tree's keys. This stream goes on with the session that sent them, as it was.
        const waiting = keysHandoffs.get(call.id);
        if (!waiting || !waiting.session.awaitingStream()) {
          deps.log.warn("no session waits for this stream", { callId: call.id });
          socket.close(1008, "nothing to resume");
          return;
        }
        keysHandoffs.delete(call.id);
        waiting.socket = socket;
        handoff = waiting;
        session = waiting.session;
        session.twilioSend = (payload) => {
          if (socket.readyState === socket.OPEN) socket.send(payload);
        };
        session.onTwilioMessage(raw);
        deps.log.info("media stream resumed", { callId: call.id });
        return;
      }
      const personal = call.callType === "personal";
      const clientService = call.callType === "client_service";
      const listen = params.resume === "listen";
      const voicemail = params.resume === "voicemail";
      const whisper = params.resume === "whisper";
      const scripted = voicemail || whisper;
      const portalTap = deps.portal && !whisper ? deps.portal : null;
      if (portalTap) {
        portalTap.attach(call.id);
        attachedCallId = call.id;
      }
      const behalf = call.onBehalfOf || "The owner";
      const selectedVoice = call.voice && isVoiceName(call.voice) ? call.voice : deps.agent.voice;
      const kind = voiceKind(selectedVoice);
      const ownerClone = kind === "owner_clone";
      const neutralVoice = kind === "neutral";
      // NO_SELF_INTRO_ENABLED: no opener on the live call. Bob's first turn is the goal. Voicemails are as they were.
      const noSelfIntro = personal && !scripted && noSelfIntroApplies(call, deps.env, selectedVoice);
      // BOB_ATTITUDE_ENABLED: a call to the person it is for (the owner calling the owner) has Bob be their AI assistant, live.
      const selfCall = personal && !scripted && deps.env.BOB_ATTITUDE_ENABLED && callsThemself(call.recipient ?? call.leadName, behalf);
      const vietnamese = vietnameseLines(call, deps.agent, deps.env);
      // PERSONAL_PHONE_TREE_FIX_ENABLED (call 6519f37a): a personal call placed as a phone tree, live with its person.
      const treeFix = personal && !scripted && personalTreeFixApplies(call, deps.env);
      // BOB_BARGE_FIX_ENABLED: a live personal person call's parts of the fix. Null when off, or for any other stream.
      const bargeFix = scripted ? null : bargeFixFor(call, deps.agent, deps.env);
      // OWNER_VOICE_OPENER_ENABLED: the scripted first line in the owner's own voice, on a live lead or casual personal person
      // call. Null when off, and for any other call or stream. A personal call's is bargeFix's template too, when it has one.
      const ownerLine = scripted ? null : ownerVoiceOpenerFor(call, deps.agent, deps.env);
      // A lead's is its opening, said where the disclosure is forced, on the stream that opens the call.
      const ownerLead = ownerLine && call.callType === "lead" && (!params.resume || listen) ? ownerLine : null;
      const liveAgent = withOwnerLeadOpener(withBargeFix(agentForLiveStream({ call, agent: deps.agent, env: deps.env }), bargeFix), ownerLead);
      const voicemailAgent = agentForLiveStream({ call, agent: deps.agent, env: deps.env, resume: "voicemail" });
      // A person-mode personal call that hears its voicemail greeting can go on as a phone tree when the greeting
      // offers a key for a live person and the goal asks for one.
      // PERSONAL_PHONE_TREE_FIX_ENABLED is for a call placed as a phone tree, so it is not this one's.
      const phoneTreeMailbox =
        listen && personal && call.callMode !== "phone_tree"
          ? {
              agent: agentForLiveStream({
                call: { ...call, callMode: "phone_tree" },
                agent: deps.agent,
                env: { ...deps.env, PERSONAL_PHONE_TREE_FIX_ENABLED: false },
              }),
              tools: personalToolDefinitions(call.allowTransfer, "phone_tree"),
            }
          : undefined;
      const brief = whisper && deps.env.HUMAN_STYLE_ENABLED ? deps.service.transferBrief(call.id) : null;
      // BOB_HUMAN_ENABLED: a live stream's register, and its clips, rendered now if they were not while it rang.
      const humanRegister = scripted ? null : humanRegisterFor(call, deps.env);
      if (humanRegister) deps.humanClips?.prepare(selectedVoice, "en", humanRegister);
      // DTMF_OUT_OF_BAND_ENABLED: a phone-tree call's menu keys go out as real digits through Twilio.
      const keysOutOfBand = deps.env.DTMF_OUT_OF_BAND_ENABLED && call.callMode === "phone_tree" && !scripted && !listen;
      const voiced = listen
        ? liveAgent
        : withOwnerLeadOpener(
            withBargeFix(agentForLiveStream({ call, agent: deps.agent, env: deps.env, resume: params.resume, brief }), bargeFix),
            ownerLead,
          );
      // PERSONAL_CASUAL_ENABLED on a personal call that is not a phone tree. The whisper leg goes to the owner, not the callee.
      let casual: CasualCall | null = null;
      if (personal && !whisper && (casualPersonalCall(deps.env, call.callMode) || placedCasualVoicemail(call))) {
        const name = sanitizePersonalName(call.onBehalfOf ?? "The owner") || "The owner";
        const persona = deps.env.PERSONAL_PERSONA_NAME;
        const selfId = deps.env.PERSONAL_OPENER_SELF_ID && !noSelfIntro;
        const message = stripVietnameseNotice(deps.env, call.screenerMessage);
        casual = {
          onBehalfOf: name,
          persona,
          opener: casualOpener({ recipient: call.recipient ?? call.leadName, persona, onBehalfOf: name, selfId }),
          selfId,
          greeting: Boolean(call.greeting?.trim()),
          screenerLine: vietnamese ? vietnameseCasualScreenerLine(message) : casualScreenerLine(message),
          // BOB_STYLE_V2_ENABLED: a voicemail_message that calls Bob an assistant is not spoken. He leaves his own.
          voicemailScript: Boolean(call.voicemailMessage?.trim()) && !skipsFormalVoicemail(call, deps.env),
          ...(deps.env.BOB_STYLE_V2_ENABLED
            ? {
                voicemailSample: casualVoicemailSample({
                  recipient: call.recipient ?? call.leadName,
                  persona,
                  onBehalfOf: name,
                  ...(namesPrincipalInVoicemail(call, deps.env) ? { namePrincipal: true } : {}),
                }),
              }
            : {}),
          ...(selfCall ? { selfCall } : {}),
        };
      }
      session = new VoiceSession({
        callId: call.id,
        lead: { name: call.leadName, notes: call.notes },
        agent: voiced,
        mailbox: listen || voicemail ? { liveAgent, voicemailAgent, amdAlready: voicemail, phoneTree: phoneTreeMailbox } : undefined,
        xaiBaseUrl: deps.env.XAI_REALTIME_URL,
        openXai: deps.openXai,
        maxCallSeconds: streamMaxSeconds({
          resume: whisper ? "whisper" : voicemail ? "voicemail" : listen ? "listen" : params.resume,
          callType: call.callType,
          maxDurationSeconds: call.maxDurationSeconds,
          leadDefault: deps.agent.maxCallSeconds,
        }),
        onLiveAnyway: () => deps.service.keepLive(call.id),
        tools: scripted
          ? []
          : clientService
          ? personalToolDefinitions(call.allowTransfer, call.callMode)
          : personal
            ? personalToolDefinitions(call.allowTransfer, call.callMode, {
                // GOAL_COMPLETION_ENABLED: record_personal_result and end_call say what the prompt says.
                ...(goalCompletionApplies(call, deps.env) ? { goalCompletion: true } : {}),
                // PERSONAL_PHONE_TREE_FIX_ENABLED: the tools name the person the call is for, as given, never the owner.
                ...(treeFix ? { principal: sanitizePersonalName(behalf) || "The owner" } : {}),
              })
            : undefined,
        languageHint:
          vietnamese && !whisper ? VIETNAMESE_LANGUAGE_HINT : personal || clientService ? languageHint(call.language) : undefined,
        instructionMode: clientService ? "client_service" : personal ? "personal" : "lead",
        guards: vietnameseGuards(vietnamese, clientService
          ? {
              correctPrices: true,
              blockCardNumbers: true,
              blockSensitive: true,
              humanCorrection: ownerClone ? OWNER_CLONE_HONEST : honestIfAsked(call.onBehalfOf ?? ""),
            }
          : personal
            ? {
                correctPrices: false,
                blockCardNumbers: true,
                humanCorrection: honestIfAsked(behalf, selfCall),
              }
            : undefined, deps.env.VI_LANGUAGE_LOCK_ENABLED && !whisper),
        log: deps.log,
        onBehalfOf: call.onBehalfOf,
        noReplyCheckInMs: deps.env.NO_REPLY_CHECK_IN_MS,
        noReplyGoodbyeMs: deps.env.NO_REPLY_GOODBYE_MS,
        phoneTree: call.callMode === "phone_tree",
        phoneTreeGoal: call.goal,
        phoneTreeNotes: call.notes,
        phoneTreeHoldFix: deps.env.PHONE_TREE_HOLD_FIX_ENABLED && call.callMode === "phone_tree" ? true : undefined,
        menuToPerson: deps.env.MENU_TO_PERSON_FIX_ENABLED && call.callMode === "phone_tree" ? true : undefined,
        // PERSONAL_PHONE_TREE_FIX_ENABLED: the goal turn is never given up for xAI's own reply, nor waited on for noise.
        personalTreeFix: treeFix ? true : undefined,
        // PHONE_TREE_TASK_ANCHOR_ENABLED: a personal call placed as a phone tree keeps its stored task in every reply.
        // The task is taken from the stored row, apart from the prompt, so the prompt is checked against it.
        taskAnchor:
          deps.env.PHONE_TREE_TASK_ANCHOR_ENABLED && personal && !scripted && call.callMode === "phone_tree"
            ? personalTaskSpec(call, deps.env.PERSONAL_PERSONA_NAME)
            : undefined,
        // PHONE_TREE_RECORDING_FIX_ENABLED (call b3d73233): a call placed as a phone tree goes live only at the end of a
        // person's turn, has its first turn cut and asked again twice at most, and is watched until they hear Bob.
        recordingFix: deps.env.PHONE_TREE_RECORDING_FIX_ENABLED && !scripted && call.callMode === "phone_tree" ? true : undefined,
        // PHONE_TREE_PREFIX_GROWTH_ENABLED (call 1d88e528): growing transcripts of one utterance are not a repeating recording.
        prefixGrowth:
          deps.env.PHONE_TREE_PREFIX_GROWTH_ENABLED && !scripted && call.callMode === "phone_tree" ? true : undefined,
        // PERSONAL_FAST_OPEN_ENABLED: on the listening stream AMD_PERSONAL_FIX_ENABLED gives a personal person call.
        fastOpen: deps.env.PERSONAL_FAST_OPEN_ENABLED && listen && personal && personalAmdFix(call, deps.env) ? true : undefined,
        noSelfIntro: noSelfIntro ? true : undefined,
        personalityMirror: deps.env.BOB_PERSONALITY_MIRROR_ENABLED && personal ? true : undefined,
        // BOB_AMBIENCE_ENABLED: a personal person call's room tone, outbound only. A phone tree and the whisper get none.
        ambience:
          deps.env.BOB_AMBIENCE_ENABLED && personal && call.callMode !== "phone_tree" && !whisper
            ? { levelDb: deps.env.BOB_AMBIENCE_LEVEL_DB, ...streamAmbience(call, deps.env, deps.log) }
            : undefined,
        // GOAL_COMPLETION_ENABLED: a live personal person call never ends on a read-back with no goodbye after it.
        goalCompletion: personal && !scripted && goalCompletionApplies(call, deps.env) ? true : undefined,
        // BOB_ATTITUDE_ENABLED: the counselor guard goes with the attitude block, so never on a phone tree.
        attitude: deps.env.BOB_ATTITUDE_ENABLED && personal && call.callMode !== "phone_tree" ? true : undefined,
        selfCall: selfCall ? true : undefined,
        // REPLY_DEDUP_ENABLED: on every call, a transcript that only re-fires its item's words is not new speech.
        replyDedup: deps.env.REPLY_DEDUP_ENABLED ? true : undefined,
        // PERSONAL_OPT_OUT_REVIEW_ENABLED: a personal call's opt-outs are logged for review. Lead and client-service stay strict.
        optOutReview: personal && deps.env.PERSONAL_OPT_OUT_REVIEW_ENABLED ? true : undefined,
        human: humanRegister
          ? {
              register: humanRegister,
              onBehalfOf: personal ? sanitizePersonalName(behalf) || "The owner" : null,
              goal: personal ? call.goal : null,
              hiddenContext: personal && deps.env.HIDDEN_CONTEXT_GUARD_ENABLED,
              personalOrLead: asksPlainQuestions(call),
              recipient: personal ? (call.recipient ?? call.leadName) : call.leadName,
              notes: personal ? call.notes : null,
              clip: deps.humanClips ? (text: string) => deps.humanClips?.take(selectedVoice, "en", text) ?? null : null,
            }
          : undefined,
        playDigits: keysOutOfBand
          ? async (digits) => {
              // The stream Twilio opens after the digits takes this session over.
              if (handoff) keysHandoffs.set(call.id, handoff);
              try {
                await deps.service.playDigits(call.id, digits);
              } catch (error) {
                if (handoff && keysHandoffs.get(call.id) === handoff) keysHandoffs.delete(call.id);
                throw error;
              }
            }
          : undefined,
        onStop: keysOutOfBand
          ? () => {
              if (!handoff) return;
              if (keysHandoffs.get(call.id) === handoff) keysHandoffs.delete(call.id);
              // Stopped between streams: no stream will close to let go of what the first one held.
              if (!handoff.socket) handoff.release();
            }
          : undefined,
        naturalTurns: naturalTurnsConfig(deps.env),
        timezone: call.timezone,
        humanStyle: deps.env.HUMAN_STYLE_ENABLED
          ? {
              context: null,
              // PERSONAL_SCOPE_FIX_ENABLED: a personal call's style block names no lead tool.
              ...(personal && deps.env.PERSONAL_SCOPE_FIX_ENABLED ? { personalScope: true } : {}),
            }
          : null,
        // Business calls only. A personal call never says it, and the whisper goes to the agency.
        // In Vietnamese mode the opener already ends with the Vietnamese notice, so the English one is not added.
        recordingNotice:
          deps.env.HUMAN_STYLE_ENABLED && deps.env.RECORD_CALLS && !personal && !whisper && !vietnamese
            ? deps.env.RECORDING_NOTICE
            : null,
        onCallerFrame: portalTap ? (payload) => portalTap.pushAudio(call.id, 0, payload) : undefined,
        onAssistantFrame: portalTap ? (payload) => portalTap.pushAudio(call.id, 1, payload) : undefined,
        onAssistantClear: portalTap ? () => portalTap.pushJson(call.id, { type: "assistant_clear", callId: call.id }) : undefined,
        // The owner's own tab plays neither the assistant's channel nor the owner's mic while the owner holds the call, so the clip goes to that tab alone.
        onClipFrame: portalTap
          ? (payload) => {
              const holder = deps.takeover?.holder(call.id);
              if (holder) portalTap.pushAudio(call.id, 2, payload, { only: holder });
            }
          : undefined,
        onClipClear: portalTap
          ? () => {
              const holder = deps.takeover?.holder(call.id);
              if (holder) portalTap.pushJson(call.id, { type: "clip_clear", callId: call.id }, { only: holder });
            }
          : undefined,
        // The whisper leg never gets the soundboard.
        soundboard: deps.soundboard && !whisper ? deps.soundboard.attach(call.id) : undefined,
        casual,
        ...latencySwitches(deps.env),
        goodbyeHold: deps.env.NO_HANGUP_MIDSPEECH_ENABLED,
        // GOODBYE_GUARD_V2_ENABLED builds on the goodbye hold, and does nothing without it.
        goodbyeGuard: deps.env.GOODBYE_GUARD_V2_ENABLED && deps.env.NO_HANGUP_MIDSPEECH_ENABLED ? true : undefined,
        // BOB_BARGE_FIX_OPENER: its templated first line plays from audio rendered while the phone rang, as here.
        // OWNER_VOICE_OPENER_ENABLED: so does the scripted first line in the owner's own voice.
        fastOpener:
          (deps.env.FAST_OPENER_ENABLED || bargeFix?.openerLine || ownerLine) && !scripted
            ? {
                prerendered: (text: string) => deps.openers?.take(call.id, text) ?? { miss: "none" as const },
                // BOB_BARGE_FIX_OPENER: whether its template is ready, for the shorter wait on a silent callee.
                ...(bargeFix?.openerLine || ownerLine ? { ready: (text: string) => deps.openers?.ready(call.id, text) ?? false } : {}),
              }
            : null,
        // FIRST_TURN_FIX_ENABLED: a casual call's own first turn, a personal call's mailbox hold, and its ask after the opening.
        firstTurnFix: firstTurnFixConfig(deps.env),
        // BOB_CALL_FIXES_ENABLED: a personal call's first turn waits for the callee and holds back the self-ID line unless
        // asked, and its phone tree hangs up on a dead recording. Lead and client-service calls never get it.
        callFixes: deps.env.BOB_CALL_FIXES_ENABLED && personal && !scripted ? true : undefined,
        // OPENER_GOAL_FIX_ENABLED: Bob's first turn sees the goal, so it never makes up a reason for the call.
        openerGoal: deps.env.OPENER_GOAL_FIX_ENABLED ? true : undefined,
        // BOB_GROUNDING_GUARD_ENABLED, with BOB_HUMAN_ENABLED: a live personal person call's reply never gives a made-up
        // name, address, number, email, or business. humanRegister is null on a voicemail and the whisper.
        groundingGuard: groundingGuardFor(call, deps.env, humanRegister),
        // GOODBYE_LOOP_CAP_ENABLED, and the joke pivot, which needs it (call 3d9c5c59): a live personal person call that
        // is closing ends itself. A phone tree, a voicemail, and the whisper keep today's.
        goodbyeLoopCap:
          personal && !scripted && call.callMode !== "phone_tree" && (deps.env.GOODBYE_LOOP_CAP_ENABLED || jokePivotApplies(call, deps.env))
            ? true
            : undefined,
        recipient: personal ? call.recipient : null,
        // BOB_SMOOTH_ENABLED: on every stream, a fragment of a turn holds the reply, and growing partials are one line.
        smooth: deps.env.BOB_SMOOTH_ENABLED ? true : undefined,
        // BOB_BARGE_FIX_ENABLED: on a live personal person call only.
        bargeFix: bargeFix ?? undefined,
        // OWNER_VOICE_OPENER_ENABLED: the line, for opener_trace source=template, and a lead's reason for not having one.
        ownerOpener: ownerOpenerOption(ownerLine, scripted ? null : ownerVoiceOpenerSkip(call, deps.agent, deps.env)),
        screener: listen
          ? {
              onBehalfOf: call.onBehalfOf || (clientService ? "the caller" : "The owner"),
              recipient: call.recipient || call.leadName,
              goal: call.goal || call.notes,
              message: stripVietnameseNotice(deps.env, call.screenerMessage),
              voicemailBehavior: call.voicemailBehavior === "end" ? "end" : "leave_message",
              waitMs: SCREENER_WAIT_MS,
              isOwnerClone: ownerClone,
              neutralVoice,
              clientService,
              persona: personal ? deps.env.PERSONAL_PERSONA_NAME : undefined,
            }
          : undefined,
        onScreenerLine: (itemId, text) => {
          const createdAt = new Date().toISOString();
          deps.store.addTranscript({
            callId: call.id,
            speaker: "screener",
            text,
            itemId,
            createdAt,
          });
          portalTap?.pushLine(call.id, { itemId, speaker: "screener", text, createdAt });
        },
        onScreenerDetected: (phrase, atMs) => deps.service.markScreener(call.id, phrase, atMs),
        onScreenerResult: (result) => deps.service.setScreenerResult(call.id, result),
        onUserLine: (itemId, text) => {
          const createdAt = new Date().toISOString();
          deps.store.addTranscript({
            callId: call.id,
            speaker: "lead",
            text,
            itemId,
            createdAt,
          });
          portalTap?.pushLine(call.id, { itemId, speaker: "lead", text, createdAt });
        },
        onAssistantLine: (itemId, text) => {
          const createdAt = new Date().toISOString();
          deps.store.addTranscript({
            callId: call.id,
            speaker: "assistant",
            text,
            itemId,
            createdAt,
          });
          portalTap?.pushLine(call.id, { itemId, speaker: "assistant", text, createdAt });
        },
        onSystemLine: (text) => {
          const createdAt = new Date().toISOString();
          deps.store.addTranscript({
            callId: call.id,
            speaker: "system",
            text,
            itemId: null,
            createdAt,
          });
          portalTap?.pushLine(call.id, { itemId: null, speaker: "system", text, createdAt });
        },
        onOptOut: (reason) => deps.service.optOut(call.id, reason),
        onTool: (tool) => applyTool(deps.service, call.id, tool),
        onEvent: (type, detail) => deps.store.addEvent(call.id, type, detail),
        onHangup: (reason) => {
          if (whisper) {
            deps.store.addEvent(call.id, "whisper_done", reason);
            if (socket.readyState === socket.OPEN) socket.close(1000, "whisper_done");
            return;
          }
          deps.service.finish(call.id, reason);
        },
        onTransfer: (args) => deps.service.prepareTransfer(call.id, args),
        executeTransfer: () => deps.service.executeTransfer(call.id),
        onPortalNotice: (text) => {
          deps.portal?.pushJson(call.id, { type: "notice", callId: call.id, text });
        },
        onTakeoverBlocked: () => {
          deps.takeover?.forceEnd(call.id, "transfer");
        },
        mode: whisper ? "whisper" : listen ? "listen" : voicemail ? "voicemail" : params.resume === "transfer_fallback" ? "transfer_fallback" : "live",
      });
      session.twilioSend = (payload) => {
        if (socket.readyState === socket.OPEN) socket.send(payload);
      };
      if (deps.takeover && !whisper) {
        const active = session;
        const control: CallControl = {
          beginTakeover: () => active.beginOwnerTakeover(),
          injectOwnerMulaw: (payload) => active.injectOwnerMulaw(payload),
          handBack: () => active.handBackToAssistant(),
          takeoverBlock: () => active.takeoverBlock(),
        };
        deps.takeover.register(call.id, control);
        registeredControl = { callId: call.id, control };
      }
      if (!whisper) {
        const active = session;
        const end = (reason: string) => active.stopForHangup(reason);
        registerLiveSession(call.id, end);
        registeredSession = { callId: call.id, end };
      }
      if (keysOutOfBand) handoff = { session, socket, release: releaseStream };
      session.onTwilioMessage(raw);
      session.start();
      deps.log.info("media stream started", { callId: call.id });
      return;
    }
    // A stream whose session went on to a later stream has nothing more to say to it.
    if (handoff && handoff.socket !== socket) return;
    session?.onTwilioMessage(raw);
  });

  socket.on("error", (error: Error) => {
    deps.log.warn("twilio media stream error", {
      callId: streamCallId || "none",
      message: error?.message ?? "media stream error",
    });
  });

  socket.on("close", (code?: number, reason?: unknown) => {
    deps.log.info("twilio media stream closed", {
      callId: streamCallId || "none",
      code: typeof code === "number" ? code : null,
      reason: socketCloseReason(reason),
    });
    if (handoff) {
      // Its session is on a later stream already, or waits for the one Twilio opens after the keys.
      if (handoff.socket !== socket) return;
      if (handoff.session.awaitingStream()) {
        handoff.socket = null;
        return;
      }
      handoff.release();
      session?.noteRemoteClose();
      return;
    }
    releaseStream();
    session?.noteRemoteClose();
  });
}

function applyTool(
  service: CallService,
  callId: string,
  tool: { name: string; args: Record<string, unknown> },
): void {
  const notes = typeof tool.args.notes === "string" ? tool.args.notes : null;
  const callbackTime = typeof tool.args.callback_time === "string" ? tool.args.callback_time : null;
  const product = typeof tool.args.product_interest === "string" ? tool.args.product_interest : null;
  if (tool.name === "record_callback") {
    service.recordOutcome(callId, "callback_booked", notes, {
      callbackTime,
      productInterest: product,
    });
    return;
  }
  if (tool.name === "mark_interested") {
    service.recordOutcome(callId, "interested", notes, { productInterest: product });
    return;
  }
  if (tool.name === "mark_not_interested") {
    service.recordOutcome(callId, "not_interested", notes);
    return;
  }
  if (tool.name === "record_personal_result" || tool.name === "record_client_service_result") {
    service.recordPersonalResult(callId, tool.args);
  }
}

/** LATENCY_TRACE_ENABLED, FAST_HANDBACK_ENABLED, and FAST_BARGE_ENABLED for a session. All false keeps today's call. */
export function latencySwitches(
  env: Pick<AppEnv, "LATENCY_TRACE_ENABLED" | "FAST_HANDBACK_ENABLED" | "FAST_BARGE_ENABLED">,
): { latencyTrace: boolean; fastHandback: boolean; fastBarge: boolean } {
  return {
    latencyTrace: env.LATENCY_TRACE_ENABLED,
    fastHandback: env.FAST_HANDBACK_ENABLED,
    fastBarge: env.FAST_BARGE_ENABLED,
  };
}

/**
 * BOB_BARGE_FIX_ENABLED (call 72b451f0): the fix's parts for a live personal person call, null for a lead,
 * client-service, or phone-tree call, and when the switch is off. The stream decides voicemail and whisper apart.
 */
export function bargeFixFor(call: CallRecord, agent: AgentConfig, env: AppEnv): BargeFixSession | null {
  const parts = bargeFixParts(env);
  if (!parts || call.callType !== "personal" || call.callMode === "phone_tree") return null;
  const goals = parts.goals;
  const phrase = goals ? requiredPhrase(call.goal, call.notes) : null;
  return {
    ...parts,
    callEffort: reasoningForCall(call, env),
    goalParts: goals ? bargeGoalParts(call.goal) : [],
    requiredPhrase: phrase,
    // OWNER_VOICE_OPENER_ENABLED: in the owner's own voice, the template is the owner's approved line.
    openerLine: ownerVoiceOpenerFor(call, agent, env) ?? bargeOpenerFor(call, agent, env, phrase),
    openerSkip: bargeOpenerSkip(call, agent, env),
  };
}

/**
 * BOB_BARGE_FIX_OPENER (call a65681ba: no template, and nothing said why): why a personal person call has no templated
 * first line, or null when it has one, or the part is off. The owner's own voice keeps its own opening until the owner decides on a
 * wording for it.
 */
export function bargeOpenerSkip(call: CallRecord, agent: AgentConfig, env: AppEnv): OpenerSkip | null {
  const parts = bargeFixParts(env);
  if (!parts?.opener || call.callType !== "personal" || call.callMode === "phone_tree") return null;
  if (!casualPersonalCall(env, call.callMode)) return "not_casual";
  if (call.greeting?.trim()) return "greeting";
  const voice = call.voice && isVoiceName(call.voice) ? call.voice : agent.voice;
  // OWNER_VOICE_OPENER_ENABLED: the owner's own voice has the owner's approved line (ownerVoiceOpenerFor), so no skip for it.
  if (voiceKind(voice) === "owner_clone" && !env.OWNER_VOICE_OPENER_ENABLED) return "owner_clone";
  if (vietnameseLines(call, agent, env)) return "vietnamese";
  return null;
}

/**
 * OWNER_VOICE_OPENER_ENABLED (the owner's GO, Nov 5 CT; calls a65681ba and 346a38fa): the scripted first line in the owner's own voice
 * (owner_clone), word for word as the owner approved it (ownerVoiceOpener), on a lead call, or on a casual personal person call
 * as BOB_BARGE_FIX_OPENER's template would be. Null when the switch is off, and for a client-service call, a phone tree,
 * a call placed with a greeting of its own, Vietnamese mode, any other voice, a personal call that is not casual, and a
 * lead whose opening says the recording notice (ownerVoiceOpenerSkip). The stream leaves voicemail and whisper out.
 */
export function ownerVoiceOpenerFor(call: CallRecord, agent: AgentConfig, env: AppEnv): string | null {
  if (!ownerVoiceOpenerCandidate(call, agent, env)) return null;
  if (call.callType === "personal") {
    if (!casualPersonalCall(env, call.callMode)) return null;
    return ownerVoiceOpener({ kind: "personal", name: casualFirstName(call.recipient ?? call.leadName) });
  }
  if (ownerVoiceOpenerSkip(call, agent, env)) return null;
  return ownerVoiceOpener({ kind: "lead", name: casualFirstName(call.leadName), reason: ownerLeadReason(call.notes) });
}

/**
 * OWNER_VOICE_OPENER_ENABLED: why a lead call in the owner's own voice has no scripted first line, for opener_skip, or null. A
 * recorded business call says the recording notice in its opening (HUMAN_STYLE_ENABLED and RECORD_CALLS), and the owner's line
 * has no room for it, so that opening stays as it is.
 */
export function ownerVoiceOpenerSkip(call: CallRecord, agent: AgentConfig, env: AppEnv): "recording_notice" | null {
  if (call.callType !== "lead" || !ownerVoiceOpenerCandidate(call, agent, env)) return null;
  return env.HUMAN_STYLE_ENABLED && env.RECORD_CALLS ? "recording_notice" : null;
}

/** A lead or personal call in the owner's own voice, with the switch on, not a phone tree, no greeting, and not in Vietnamese. */
function ownerVoiceOpenerCandidate(call: CallRecord, agent: AgentConfig, env: AppEnv): boolean {
  if (!env.OWNER_VOICE_OPENER_ENABLED || (call.callType !== "lead" && call.callType !== "personal")) return false;
  if (call.callMode === "phone_tree" || call.greeting?.trim()) return false;
  const voice = call.voice && isVoiceName(call.voice) ? call.voice : agent.voice;
  return voiceKind(voice) === "owner_clone" && !vietnameseLines(call, agent, env);
}

/** The session's ownerOpener: the line, or a lead's reason for none. Undefined when neither, as with the switch off. */
function ownerOpenerOption(line: string | null, skip: "recording_notice" | null): { line: string | null; skip?: "recording_notice" } | undefined {
  if (line) return { line };
  return skip ? { line: null, skip } : undefined;
}

/** OWNER_VOICE_OPENER_ENABLED: a lead's opening is the owner's line, forced and rendered where the disclosure was. */
function withOwnerLeadOpener(agent: AgentConfig, line: string | null): AgentConfig {
  return line ? { ...agent, disclosure: line } : agent;
}

/**
 * BOB_BARGE_FIX_OPENER: the templated first line ("Hey Jordan, it's Bob, Alex's AI. Got a sec?") on a casual personal
 * person call with no greeting of its own, in any voice but the owner's own (OWN_VOICE keeps its own opening), and not in
 * Vietnamese mode, where Bob says his hello in his own Vietnamese words. Null otherwise.
 */
export function bargeOpenerFor(call: CallRecord, agent: AgentConfig, env: AppEnv, phrase?: string | null): string | null {
  const parts = bargeFixParts(env);
  if (!parts?.opener || call.callType !== "personal" || call.callMode === "phone_tree") return null;
  if (!casualPersonalCall(env, call.callMode) || call.greeting?.trim()) return null;
  const voice = call.voice && isVoiceName(call.voice) ? call.voice : agent.voice;
  if (voiceKind(voice) === "owner_clone" || vietnameseLines(call, agent, env)) return null;
  return templatedOpener({
    first: casualFirstName(call.recipient ?? call.leadName),
    persona: sanitizePersonalName(env.PERSONAL_PERSONA_NAME, 40) || "Bob",
    onBehalfOf: sanitizePersonalName(call.onBehalfOf ?? "The owner") || "The owner",
    phrase: phrase === undefined ? (parts.goals ? requiredPhrase(call.goal, call.notes) : null) : phrase,
  });
}

/**
 * BOB_BARGE_FIX_ENABLED: the live agent with the fix's prompt lines after its own, and, with BOB_BARGE_FIX_REASONING on a
 * call that would reason (VOICE_REASONING_ROLEPLAY=high), no reasoning by default: a turn that needs it asks for it.
 */
function withBargeFix(agent: AgentConfig, fix: BargeFixSession | null): AgentConfig {
  if (!fix) return agent;
  const block = bargeFixPromptBlock({
    opener: fix.openerLine,
    parts: fix.goals ? fix.goalParts : [],
    phrase: fix.goals ? fix.requiredPhrase : null,
  });
  const reasoning = fix.reasoning && fix.callEffort === "high" && agent.reasoningEffort === "high";
  if (!block && !reasoning) return agent;
  return {
    ...agent,
    ...(block ? { instructions: `${agent.instructions}\n\n${block}` } : {}),
    ...(reasoning ? { reasoningEffort: "none" as const } : {}),
  };
}

/**
 * The line rendered while a call rings. BOB_BARGE_FIX_OPENER: its templated first line, whatever FAST_OPENER_ENABLED
 * says. Otherwise FAST_OPENER_ENABLED's own (openerForCall), and nothing when that is off.
 */
export function dialOpenerFor(call: CallRecord, agent: AgentConfig, env: AppEnv): OpenerRequest | null {
  // OWNER_VOICE_OPENER_ENABLED: the scripted first line in the owner's own voice, whatever the other switches say.
  const owner = ownerVoiceOpenerFor(call, agent, env);
  if (owner) {
    const voice = call.voice && isVoiceName(call.voice) ? call.voice : agent.voice;
    return { text: owner, voice, language: call.callType === "personal" ? languageHint(call.language) : "en" };
  }
  const template = bargeOpenerFor(call, agent, env);
  if (template) {
    const voice = call.voice && isVoiceName(call.voice) ? call.voice : agent.voice;
    return { text: template, voice, language: languageHint(call.language) };
  }
  return env.FAST_OPENER_ENABLED ? openerForCall(call, agent, env) : null;
}

/**
 * FAST_OPENER_ENABLED: what a call's first line will be, to render while it rings: Bob's casual hello on a casual call,
 * or the scripted opening the live session forces, built the same way. The session plays the audio only if the line it
 * is about to say is word for word the same. Null for a phone tree, which opens on a person it has not reached yet,
 * and for Bob's casual hello on a Vietnamese call, which he says in his own Vietnamese words.
 */
export function openerForCall(call: CallRecord, agent: AgentConfig, env: AppEnv): OpenerRequest | null {
  if (call.callMode === "phone_tree") return null;
  const personal = call.callType === "personal";
  const vietnamese = vietnameseLines(call, agent, env);
  const voice = call.voice && isVoiceName(call.voice) ? call.voice : agent.voice;
  const language = vietnamese
    ? VIETNAMESE_LANGUAGE_HINT
    : personal || call.callType === "client_service"
      ? languageHint(call.language)
      : "en";
  // NO_SELF_INTRO_ENABLED: the live session forces no opener, and a casual hello says no name.
  const noSelfIntro = personal && noSelfIntroApplies(call, env, voice);
  if (personal && casualPersonalCall(env, call.callMode) && !call.greeting?.trim()) {
    if (vietnamese) return null;
    const name = sanitizePersonalName(call.onBehalfOf ?? "The owner") || "The owner";
    const persona = env.PERSONAL_PERSONA_NAME;
    const selfId = env.PERSONAL_OPENER_SELF_ID && !noSelfIntro;
    return { text: casualOpener({ recipient: call.recipient ?? call.leadName, persona, onBehalfOf: name, selfId }), voice, language };
  }
  if (noSelfIntro) return null;
  const live = agentForLiveStream({ call, agent, env });
  // As the session's reducer agent: with natural turns, a part of day in the opening is the callee's.
  const disclosure =
    naturalTurnsConfig(env) && /\bgood (?:morning|afternoon|evening)\b/i.test(live.disclosure)
      ? fitGreetingToClock(live.disclosure, localClock(call.timezone, new Date()))
      : live.disclosure;
  const recordingNotice =
    env.HUMAN_STYLE_ENABLED && env.RECORD_CALLS && !personal && !vietnamese ? env.RECORDING_NOTICE : null;
  const text = spokenOpening({ ...live, disclosure }, recordingNotice);
  return text ? { text, voice, language } : null;
}
