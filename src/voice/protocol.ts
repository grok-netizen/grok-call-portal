import type { AgentConfig, NaturalTurns } from "../config.js";
import { stripRecordingNotice } from "../calls/recording.js";
import {
  assistantClaimedHuman,
  assistantQuotedPrice,
  assistantSpokeSensitive,
  containsOptOut,
} from "../compliance/phrases.js";
import { assistantClaimedHumanVi, assistantQuotedPriceVi, containsOptOutVi } from "../compliance/phrases-vi.js";
import { speechHasUnlistedSensitiveNumber } from "./dtmf.js";
import { isNonSpeechPlaceholder } from "./phone-tree.js";
import { isNonSpeechPlaceholderVi } from "./phone-tree-vi.js";
import { clearOptOutIntent } from "../calls/opt-out-review.js";
import { withHumanStyle, withRecordingNotice, type HumanStyle } from "./human-style.js";
import { trimOldModelLines } from "./prompt-trim.js";
import { naturalTurnsInstructions, type LocalClock } from "./natural.js";

export interface LeadContext {
  name: string;
  notes: string | null;
}

export interface SessionState {
  phase: "configuring" | "disclosing" | "live" | "goodbye" | "done";
  optOut: boolean;
  goodbyeSent: boolean;
  correctedHuman: boolean;
  correctedPrice: boolean;
  assistantSpeaking: boolean;
  hangupAfterPlayback: boolean;
  skipPlaybackDones: number;
  suppressDisclosure: boolean;
  transferPending: boolean;
  fallbackOpening: boolean;
  fallbackContinue: boolean;
  voicemailOpening: boolean;
  disclosureSent: boolean;
  callerSpoke: boolean;
  conversationId: string | null;
  assistantBuffers: Record<string, string>;
}

export type ProtocolEffect =
  | { kind: "xai"; body: Record<string, unknown> }
  | { kind: "audio"; payload: string }
  | { kind: "clear" }
  | { kind: "user_line"; itemId: string; text: string }
  | { kind: "assistant_line"; itemId: string; text: string }
  /** A model line that only captions saying nothing, such as "Silence.". It is not written as speech. */
  | { kind: "nonspeech_line"; itemId: string; text: string }
  /** A line from a reply that was cancelled before any of it played. It is not written as speech. */
  | { kind: "cancelled_line"; itemId: string; text: string }
  | { kind: "system_line"; text: string }
  | { kind: "opt_out"; reason: string }
  /** PERSONAL_OPT_OUT_REVIEW_ENABLED on a personal call: words that ask not to be called, logged for a person to review. */
  | { kind: "possible_opt_out"; text: string }
  | { kind: "tool"; name: string; callId: string; args: Record<string, unknown> }
  | { kind: "playback_finished" }
  | { kind: "transfer_ready" }
  | { kind: "conversation_id"; id: string }
  /** Natural turns: the scripted opening finished. The model waits for the callee instead of speaking again. */
  | { kind: "opening_done" };

export function initialSessionState(): SessionState {
  return {
    phase: "configuring",
    optOut: false,
    goodbyeSent: false,
    correctedHuman: false,
    correctedPrice: false,
    assistantSpeaking: false,
    hangupAfterPlayback: false,
    skipPlaybackDones: 0,
    suppressDisclosure: false,
    transferPending: false,
    fallbackOpening: false,
    fallbackContinue: false,
    voicemailOpening: false,
    disclosureSent: false,
    callerSpoke: false,
    conversationId: null,
    assistantBuffers: {},
  };
}

export function sanitizeData(value: string, max: number): string {
  return value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

export interface SpeechGuards {
  correctPrices?: boolean;
  humanCorrection?: string;
  blockCardNumbers?: boolean;
  blockSensitive?: boolean;
  /**
   * VIETNAMESE_MODE_ENABLED and a Vietnamese call: the Vietnamese opt-out, human-claim, and price
   * checks run as well as the English ones, and the phone tree reads Vietnamese language options.
   */
  vietnamese?: boolean;
  /** VI_LANGUAGE_LOCK_ENABLED on a Vietnamese call: a reply that comes out mostly English is stopped and asked for again. */
  languageLock?: boolean;
  priceCorrection?: string;
  sensitiveCorrection?: string;
  numberCorrection?: string;
}

export interface SessionUpdateOptions {
  tools?: Record<string, unknown>[];
  languageHint?: string;
  instructionMode?: "lead" | "personal" | "client_service";
  manualTurns?: boolean;
  /** Set only when NATURAL_TURNS_ENABLED is on. Null or missing keeps today's payload. */
  natural?: NaturalSession | null;
  /** Set only when HUMAN_STYLE_ENABLED is on. Null or missing keeps today's payload. */
  humanStyle?: HumanStyle | null;
  /** FIRST_TURN_FIX_ENABLED: turn detection's threshold until the callee's first words are in. Missing keeps today's. */
  vadThreshold?: number;
}

export interface NaturalSession {
  vad: NaturalTurns["vad"];
  /** The callee's clock for the greeting rule. Null when the timezone is unknown. */
  clock?: LocalClock | null;
  /** PERSONAL_CASUAL_ENABLED with no scripted opening: Bob's own first line is the opening. */
  casualOpening?: boolean;
  /** FIRST_TURN_FIX_ENABLED with a casual opening: its reason comes only from the goal. */
  noInventedReason?: boolean;
}

/**
 * Server VAD turn detection. Without natural turns this is exactly today's `{ type: "server_vad" }`. `threshold`
 * replaces the configured one, or xAI's default without natural turns (FIRST_TURN_FIX_ENABLED).
 */
export function serverVad(vad?: NaturalTurns["vad"] | null, threshold?: number): Record<string, unknown> {
  if (!vad) return threshold === undefined ? { type: "server_vad" } : { type: "server_vad", threshold };
  return {
    type: "server_vad",
    threshold: threshold ?? vad.threshold,
    prefix_padding_ms: vad.prefixPaddingMs,
    ...(vad.silenceDurationMs == null ? {} : { silence_duration_ms: vad.silenceDurationMs }),
  };
}

export function buildInstructions(
  agent: AgentConfig,
  lead: LeadContext,
  mode: "lead" | "personal" | "client_service" = "lead",
  natural?: { clock?: LocalClock | null; casualOpening?: boolean; noInventedReason?: boolean } | null,
  humanStyle?: HumanStyle | null,
): string {
  const base = baseInstructions(agent, lead, mode);
  const turns = natural
    ? `${base}\n\n${naturalTurnsInstructions(natural.clock ?? null, natural.casualOpening === true, natural.noInventedReason === true)}`
    : base;
  // Client facts are for lead and client-service calls. A personal call gets the style only.
  const styled = humanStyle ? withHumanStyle(turns, mode === "personal" ? { ...humanStyle, context: null } : humanStyle) : turns;
  // BOB_STYLE_V2_ENABLED: Bob's style block is said after every other block.
  const finished = agent.styleBlock ? `${styled}\n\n${agent.styleBlock}` : styled;
  // BOB_PERSONALITY_MIRROR_ENABLED: on a personal call, the personality block comes after even that.
  const personality = agent.personalityBlock ? `${finished}\n\n${agent.personalityBlock}` : finished;
  // BOB_ATTITUDE_ENABLED: on a personal call, the attitude block comes after that.
  const attitude = agent.attitudeBlock ? `${personality}\n\n${agent.attitudeBlock}` : personality;
  // BOB_HUMAN_ENABLED (follow-up 9d): the old-model workaround lines go, and the human block is the very last part.
  const trimmed = agent.promptTrim ? trimOldModelLines(attitude) : attitude;
  return agent.humanBlock ? `${trimmed}\n\n${agent.humanBlock}` : trimmed;
}

function baseInstructions(agent: AgentConfig, lead: LeadContext, mode: "lead" | "personal" | "client_service"): string {
  if (mode === "personal" || mode === "client_service") return agent.instructions;
  const name = sanitizeData(lead.name, 80) || "the person on the form";
  const notes = lead.notes ? sanitizeData(lead.notes, 500) : "none";
  return `${agent.instructions}\n\n# Lead data\nLead name: ${name}\nForm notes: ${notes}`;
}

export function toolDefinitions(): Record<string, unknown>[] {
  return [
    {
      type: "function",
      name: "record_callback",
      description:
        "Book a callback with a human licensed agent. Use only after the person wants a callback and gives a day or time of day.",
      parameters: {
        type: "object",
        properties: {
          product_interest: {
            type: "string",
            enum: ["auto", "home", "both", "other", "unsure"],
          },
          callback_time: {
            type: "string",
            description: "When they want a person to call, in their words.",
          },
          notes: { type: "string" },
        },
        required: ["product_interest", "callback_time"],
      },
    },
    {
      type: "function",
      name: "mark_interested",
      description: "The person wants help but has not given a callback time yet.",
      parameters: {
        type: "object",
        properties: {
          product_interest: {
            type: "string",
            enum: ["auto", "home", "both", "other", "unsure"],
          },
        },
        required: ["product_interest"],
      },
    },
    {
      type: "function",
      name: "mark_not_interested",
      description: "The person does not want a quote or a callback, and did not ask to be removed from the list.",
      parameters: { type: "object", properties: {} },
    },
    {
      type: "function",
      name: "opt_out",
      description:
        "The person asked not to be called, to be removed, or to stop. Call this immediately and do not argue.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
      },
    },
    {
      type: "function",
      name: "transfer_to_human",
      description:
        "Connect the lead to a person at the caller right now. Use only after they agree they want to talk to a person now. Do not use this to book a later callback.",
      parameters: {
        type: "object",
        properties: {
          product_interest: {
            type: "string",
            enum: ["auto", "home", "both", "other", "unsure"],
          },
          reason: { type: "string", description: "Why they want a person now, in their words." },
        },
        required: ["product_interest"],
      },
    },
    {
      type: "function",
      name: "end_call",
      description: "End the call after you have said goodbye or confirmed the callback.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
      },
    },
  ];
}

export function sessionUpdate(
  agent: AgentConfig,
  lead: LeadContext,
  options?: SessionUpdateOptions,
): Record<string, unknown> {
  const session: Record<string, unknown> = {
    voice: agent.voice,
    instructions: buildInstructions(
      agent,
      lead,
      options?.instructionMode ?? "lead",
      options?.natural,
      options?.humanStyle,
    ),
    reasoning: { effort: agent.reasoningEffort },
    turn_detection: options?.manualTurns ? null : serverVad(options?.natural?.vad, options?.vadThreshold),
    resumption: { enabled: true },
    tools: options?.tools ?? toolDefinitions(),
    audio: {
      input: {
        format: { type: "audio/pcmu" },
        transcription: {
          model: "grok-transcribe",
          language_hint: options?.languageHint || "en",
          keyterms: agent.keyterms,
        },
      },
      output: {
        format: { type: "audio/pcmu" },
      },
    },
  };
  if (agent.replace && Object.keys(agent.replace).length > 0) {
    session.replace = agent.replace;
  }
  return { type: "session.update", session };
}

export const OWNER_HANDOFF_TEXT =
  "The owner just spoke. Continue from here. Do not greet and do not repeat what the owner said.";

/** With natural turns on, the handback note asks for a short check-in, which the server then asks xAI to speak. */
export const OWNER_HANDOFF_NATURAL_TEXT =
  "The owner was on the call and just handed it back to you. You did not hear what the owner said. Check back in with one short line such as 'Sorry, I'm back.' Then pick up where the call left off and keep working toward the goal. Do not greet again or say hello, and do not repeat or guess at what the owner said.";

/**
 * PHONE_TREE_TASK_ANCHOR_ENABLED, without natural turns: "do not repeat what the owner said" read as if Bob had heard
 * The owner, who is never in xAI's input. This note says he did not, so he never quotes or makes up the owner's words.
 */
export const OWNER_HANDOFF_UNHEARD_TEXT =
  "The owner was on the call and just handed it back to you. You did not hear what the owner said, so never quote it, repeat it, or guess at what was said or agreed. Continue from here and keep working toward the goal. Do not greet again or say hello.";

export function ownerHandoffItem(natural = false, unheard = false): Record<string, unknown> {
  return {
    type: "conversation.item.create",
    item: {
      type: "message",
      role: "system",
      content: [{ type: "input_text", text: natural ? OWNER_HANDOFF_NATURAL_TEXT : unheard ? OWNER_HANDOFF_UNHEARD_TEXT : OWNER_HANDOFF_TEXT }],
    },
  };
}

export function forceMessage(text: string, interruptible: boolean): Record<string, unknown> {
  return {
    type: "conversation.item.create",
    item: {
      type: "force_message",
      role: "assistant",
      interruptible,
      content: [{ type: "output_text", text }],
    },
  };
}

/** FAST_OPENER_ENABLED: a line already said from audio rendered ahead, for the conversation. xAI does not speak it. */
export function assistantMessage(text: string): Record<string, unknown> {
  return {
    type: "conversation.item.create",
    item: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text }],
    },
  };
}

export function continueAfterTransferFallback(): Record<string, unknown> {
  return {
    type: "response.create",
    response: {
      instructions:
        "The lead just heard that a person is not available right now. Do not repeat a long apology. Ask for the best day and time for a licensed agent to call back, then call record_callback. Do not call transfer_to_human. Do not claim the transfer connected.",
    },
  };
}

export const WRAP_UP_BEFORE_LIMIT_MS = 60_000;

export function noReplyCheckIn(): Record<string, unknown> {
  return {
    type: "response.create",
    response: {
      instructions:
        'The other person has been silent since you last spoke. Say one short natural check-in, such as "Are you still there?" Stay in your current voice and persona. Do not claim to be a human or a real person. Do not start a new topic, do not pitch, and do not call any tools. Then wait.',
    },
  };
}

/**
 * NO_HANGUP_MIDSPEECH_ENABLED: the callee said more after the assistant's goodbye, and it needs an answer. The answer is
 * short and ends the call again.
 */
export function answerAfterGoodbye(): Record<string, unknown> {
  return {
    type: "response.create",
    response: {
      instructions:
        "The other person spoke after your goodbye. If they only said thanks or okay, just say a short bye and call end_call. Otherwise answer what they said in one or two short sentences, and if nothing more is needed, say goodbye and call end_call. Stay in your current voice and persona. Do not claim to be a human or a real person. Do not start a new topic and do not pitch.",
    },
  };
}

/** GOODBYE_GUARD_V2_ENABLED (call 5bfe689f): what end_call answers when the model ends the call on a bare thank-you. */
export const THANKS_NOT_GOODBYE =
  "Not ended: they only said thank you, and a thank you is not a goodbye. Keep chatting, or say a short bye first, then call end_call.";

/** GOODBYE_GUARD_V2_ENABLED: after that end_call is turned down, the assistant goes on, and says bye before it ends the call. */
export function answerAfterThanks(): Record<string, unknown> {
  return {
    type: "response.create",
    response: {
      instructions:
        "They only said thank you. A thank you is not a goodbye, so the call is still on. Answer them in a few words, and keep chatting if there is more to say. To end the call, say a short bye first, then call end_call. Stay in your current voice and persona. Do not claim to be a human or a real person. Do not start a new topic and do not pitch.",
    },
  };
}

/** GOODBYE_GUARD_V2_ENABLED: the one-line bye the assistant says when it ended a call with no words of its own. */
export const GUARD_BYE = "Alright, take care, bye!";
export const GUARD_BYE_CASUAL = "Alright, talk later!";
export const GUARD_BYE_VIETNAMESE = "Dạ, chào anh chị nha.";

export function noReplyGoodbye(input: {
  mode: "lead" | "personal" | "client_service";
  onBehalfOf?: string | null;
  /** BOB_STYLE_V2_ENABLED: a personal call promises nothing for the person it calls for. */
  styleV2?: boolean;
}): Record<string, unknown> {
  const behalf = sanitizeData(input.onBehalfOf ?? "", 80);
  const follow =
    input.mode === "client_service"
      ? "Say that the caller will follow up. Do not name an individual agent."
      : input.mode === "personal"
        ? input.styleV2
          ? `Say that you will let ${behalf || "The owner"} know.`
          : `Say that ${behalf || "The owner"} will reach out.`
        : "Say that someone from the caller will follow up.";
  return {
    type: "response.create",
    response: {
      instructions: `The other person is still silent after a check-in. Say one brief polite goodbye. ${follow} Do not claim to be a human or a real person. Do not ask a question. Do not call any tools. Then stop.`,
    },
  };
}

export function wrapUpBeforeLimit(): Record<string, unknown> {
  return {
    type: "response.create",
    response: {
      instructions:
        "About one minute is left on this call. Politely wrap up. Summarize what you agreed if that is useful. Say goodbye in a complete sentence. Do not start a new question, and do not stop mid-sentence. Then call end_call.",
    },
  };
}

/** `answer` is FIRST_TURN_FIX_ENABLED's note on how a personal call was answered (answerNote). Missing keeps today's turn. */
export function continueAfterDisclosure(mode: "lead" | "personal" | "client_service" = "lead", answer?: string): Record<string, unknown> {
  if (mode === "client_service") {
    return {
      type: "response.create",
      response: {
        instructions:
          "The opening line was already spoken. Do not say it again. Ask who you are speaking with. If they are a listed insured, ask one short question about the existing policy, then wait. If they are not, ask them to have the insured call the caller at (713) 555-0100 and do not discuss the policy. Do not call end_call until they have replied, unless they are not a listed insured. Do not name an individual agent.",
      },
    };
  }
  if (mode === "personal") {
    return {
      type: "response.create",
      response: {
        instructions: `The opening greeting was already spoken verbatim. Do not say it again. Do not say hello a second time.${
          answer ? ` ${answer}` : ""
        } Ask one short question that moves the task forward, then stop and wait for their answer. Do not call end_call or record_personal_result until they have replied. Do not mention tools, recordings, or that the line is closed.`,
      },
    };
  }
  return {
    type: "response.create",
    response: {
      instructions:
        "The required AI disclosure has already been spoken. Do not repeat it unless they ask who you are. Greet them briefly, ask if this is a good time, and start the qualifying questions.",
    },
  };
}

/**
 * Natural turns: the callee stayed quiet after the scripted opening. One short line from the
 * purpose, with no second greeting.
 */
/** `answer` is FIRST_TURN_FIX_ENABLED's note on how a personal call was answered (answerNote). Missing keeps today's turn. */
export function continueAfterOpening(mode: "lead" | "personal" | "client_service" = "lead", answer?: string): Record<string, unknown> {
  const ask =
    mode === "client_service"
      ? "In one short sentence, ask who you are speaking with."
      : mode === "personal"
        ? "In one short sentence, say why you are calling, taken from the goal."
        : "In one short sentence, ask if this is a good time to talk.";
  return {
    type: "response.create",
    response: {
      instructions: `The opening line was already spoken and they have not answered yet. Do not greet again or say hello, and do not repeat the opening line. ${
        answer ? `${answer} ` : ""
      }${ask} Then stop and wait for their answer. Do not call any tools.`,
    },
  };
}

export function functionOutput(callId: string, output: unknown): Record<string, unknown> {
  return {
    type: "conversation.item.create",
    item: {
      type: "function_call_output",
      call_id: callId,
      output: JSON.stringify(output),
    },
  };
}

export function xaiRealtimeUrl(base: string, model: string, conversationId?: string | null): string {
  const url = new URL(base);
  url.searchParams.set("model", model);
  if (conversationId) url.searchParams.set("conversation_id", conversationId);
  return url.toString();
}

/** Cancellation misses are logged, not shown on the call transcript. */
export function isBenignXaiError(message: string): boolean {
  return /cancellation failed|no active response/i.test(message);
}

/** xAI turned a response.create down because a reply was already being made: no reply is made for that ask. */
export function isActiveResponseRefusal(message: string): boolean {
  return /already has an active response/i.test(message);
}

/** The scripted opening as spoken: the disclosure, then the recording notice when one is given. */
export function spokenOpening(agent: AgentConfig, recordingNotice?: string | null): string {
  const opening = stripRecordingNotice(agent.disclosure);
  return recordingNotice ? withRecordingNotice(opening, recordingNotice) : opening;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  return value as Record<string, unknown>;
}

function audioPayload(event: Record<string, unknown>): string | null {
  const delta = event.delta ?? event.audio;
  return typeof delta === "string" && delta.length > 0 ? delta : null;
}

export function reduceXaiEvent(
  state: SessionState,
  event: Record<string, unknown>,
  agent: AgentConfig,
  guards?: SpeechGuards,
  options?: {
    mode?: "lead" | "personal" | "client_service";
    allowedNumbers?: ReadonlySet<string>;
    /** The session judges barge-in itself, so speech_started does not clear at once. */
    naturalTurns?: boolean;
    /** HUMAN_STYLE_ENABLED on a recorded business call: said in the same breath as the opening. */
    recordingNotice?: string | null;
    /** A response the session cancelled before any of its audio went out. Its transcript is not written as an assistant line. */
    unheardResponseId?: string | null;
    /** FIRST_TURN_FIX_ENABLED on a personal call: how they answered, for the ask after the opening. Missing keeps today's. */
    answerNote?: string;
    /**
     * PERSONAL_OPT_OUT_REVIEW_ENABLED on a personal call: only a clear ask not to be called counts, and it is a possible
     * opt-out for a person to review, not an opt-out: no goodbye line, and the call goes on. opt_out from the model does
     * not end the call either. Missing keeps today's opt-outs.
     */
    optOutReview?: boolean;
    /**
     * BOB_SMOOTH_ENABLED: the id a caller transcript is written under, from xAI's item id (null when it sent none), the
     * words, and whether they are final. Missing keeps today's ids: xAI's, or a new "lead-<time>" one.
     */
    transcriptItemId?: (itemId: string | null, text: string, final: boolean) => string;
  },
): { state: SessionState; effects: ProtocolEffect[] } {
  const next: SessionState = {
    ...state,
    assistantBuffers: { ...state.assistantBuffers },
  };
  const effects: ProtocolEffect[] = [];
  const type = typeof event.type === "string" ? event.type : "";

  if (type === "conversation.created") {
    const conversation = asRecord(event.conversation);
    const id = conversation && typeof conversation.id === "string" ? conversation.id : null;
    if (id) {
      next.conversationId = id;
      effects.push({ kind: "conversation_id", id });
    }
  }

  if (type === "session.updated" && next.phase === "configuring") {
    const opening = stripRecordingNotice(agent.disclosure);
    const fallback = stripRecordingNotice(agent.transfer.fallbackMessage);
    if (next.voicemailOpening) {
      next.voicemailOpening = false;
      next.phase = "goodbye";
      next.hangupAfterPlayback = true;
      next.goodbyeSent = true;
      next.disclosureSent = true;
      next.suppressDisclosure = false;
      effects.push({ kind: "xai", body: forceMessage(opening, false) });
      effects.push({ kind: "assistant_line", itemId: "voicemail", text: opening });
    } else if (next.fallbackOpening) {
      next.fallbackOpening = false;
      next.fallbackContinue = true;
      next.phase = "live";
      next.suppressDisclosure = false;
      effects.push({ kind: "xai", body: forceMessage(fallback, false) });
      effects.push({ kind: "assistant_line", itemId: "transfer-fallback", text: fallback });
      effects.push({ kind: "system_line", text: "Transfer did not connect. Returned to book a callback." });
    } else if (next.hangupAfterPlayback && next.disclosureSent) {
      next.phase = "goodbye";
      next.suppressDisclosure = false;
    } else if (next.suppressDisclosure || next.disclosureSent) {
      next.phase = "live";
      next.suppressDisclosure = false;
    } else {
      next.phase = "disclosing";
      next.disclosureSent = true;
      next.goodbyeSent = false;
      const disclosure = spokenOpening(agent, options?.recordingNotice);
      effects.push({ kind: "xai", body: forceMessage(disclosure, false) });
      effects.push({ kind: "assistant_line", itemId: "disclosure", text: disclosure });
    }
  }

  if (
    type === "input_audio_buffer.speech_started" &&
    next.assistantSpeaking &&
    next.phase === "live" &&
    !options?.naturalTurns
  ) {
    next.assistantSpeaking = false;
    effects.push({ kind: "clear" });
  }

  if (type === "response.created") {
    next.assistantSpeaking = true;
  }

  if (type === "response.output_audio.delta" || type === "response.audio.delta") {
    const payload = audioPayload(event);
    if (payload) effects.push({ kind: "audio", payload });
  }

  if (type === "response.output_audio_transcript.delta" || type === "response.audio_transcript.delta") {
    const itemId = typeof event.item_id === "string" ? event.item_id : "assistant-current";
    const delta = typeof event.delta === "string" ? event.delta : "";
    next.assistantBuffers[itemId] = (next.assistantBuffers[itemId] ?? "") + delta;
  }

  if (type === "response.output_audio_transcript.done" || type === "response.audio_transcript.done") {
    const itemId = typeof event.item_id === "string" ? event.item_id : `assistant-${Date.now()}`;
    const transcript =
      typeof event.transcript === "string" && event.transcript.trim()
        ? event.transcript
        : (next.assistantBuffers[itemId] ?? "");
    delete next.assistantBuffers[itemId];
    const spoken = transcript.trim();
    const disclosureEcho =
      next.disclosureSent &&
      (spoken === stripRecordingNotice(agent.disclosure) || spoken === spokenOpening(agent, options?.recordingNotice));
    const responseId = typeof event.response_id === "string" ? event.response_id : "";
    const cancelled = responseId !== "" && responseId === options?.unheardResponseId;
    if (spoken && !disclosureEcho) {
      // In Vietnamese mode a caption for silence may be in Vietnamese, such as "(im lặng)".
      const quiet = isNonSpeechPlaceholder(spoken) || (guards?.vietnamese === true && isNonSpeechPlaceholderVi(spoken));
      const kind = cancelled ? "cancelled_line" : quiet ? "nonspeech_line" : "assistant_line";
      effects.push({ kind, itemId, text: spoken });
      if (
        !next.correctedHuman &&
        (assistantClaimedHuman(spoken) || (guards?.vietnamese === true && assistantClaimedHumanVi(spoken)))
      ) {
        next.correctedHuman = true;
        effects.push({
          kind: "xai",
          body: forceMessage(
            guards?.humanCorrection ??
              "I need to correct that. I am an AI assistant calling for the caller. I am not a person.",
            false,
          ),
        });
        effects.push({
          kind: "system_line",
          text: "Corrected an assistant claim that sounded human.",
        });
      } else if (guards?.blockSensitive && assistantSpokeSensitive(spoken)) {
        effects.push({
          kind: "xai",
          body: forceMessage(
            guards.sensitiveCorrection ??
              "I need to correct that. I can't read a bank account, routing number, date of birth, VIN, or full street address. Please call the caller at 555-0100.",
            false,
          ),
        });
        effects.push({ kind: "system_line", text: "Blocked sensitive account details." });
      } else if (
        guards?.blockCardNumbers &&
        speechHasUnlistedSensitiveNumber(spoken, options?.allowedNumbers ?? new Set())
      ) {
        effects.push({
          kind: "xai",
          body: forceMessage(guards.numberCorrection ?? "Sorry, I can't read that number out.", false),
        });
        effects.push({ kind: "system_line", text: "Blocked a sensitive number." });
      } else if (
        guards?.correctPrices !== false &&
        !next.correctedPrice &&
        (assistantQuotedPrice(spoken) || (guards?.vietnamese === true && assistantQuotedPriceVi(spoken)))
      ) {
        next.correctedPrice = true;
        effects.push({
          kind: "xai",
          body: forceMessage(
            guards?.priceCorrection ??
              "I need to correct that. I cannot quote a price. A licensed agent at the caller will go over numbers with you.",
            false,
          ),
        });
        effects.push({ kind: "system_line", text: "Corrected a price quote from the assistant." });
      }
    }
  }

  if (
    type === "conversation.item.input_audio_transcription.updated" ||
    type === "conversation.item.input_audio_transcription.completed"
  ) {
    const given = typeof event.item_id === "string" ? event.item_id : null;
    const transcript = typeof event.transcript === "string" ? event.transcript.trim() : "";
    if (transcript) {
      const itemId = options?.transcriptItemId
        ? options.transcriptItemId(given || null, transcript, type.endsWith(".completed"))
        : (given ?? `lead-${Date.now()}`);
      next.callerSpoke = true;
      effects.push({ kind: "user_line", itemId, text: transcript });
      if (options?.optOutReview) {
        if (
          type.endsWith(".completed") &&
          (clearOptOutIntent(transcript) || (guards?.vietnamese === true && containsOptOutVi(transcript, true)))
        ) {
          effects.push({ kind: "possible_opt_out", text: transcript });
        }
      } else if (
        !next.optOut &&
        (containsOptOut(transcript, agent.optOutPhrases) ||
          (guards?.vietnamese === true && containsOptOutVi(transcript, type.endsWith(".completed"))))
      ) {
        next.optOut = true;
        next.phase = "goodbye";
        next.hangupAfterPlayback = true;
        next.goodbyeSent = true;
        if (next.assistantSpeaking) next.skipPlaybackDones += 1;
        effects.push({ kind: "opt_out", reason: "Caller asked to stop." });
        effects.push({ kind: "xai", body: forceMessage(agent.goodbyeOptOut, false) });
        effects.push({ kind: "assistant_line", itemId: "opt-out-goodbye", text: agent.goodbyeOptOut });
      }
    }
  }

  if (type === "response.function_call_arguments.done") {
    const name = typeof event.name === "string" ? event.name : "";
    const callId = typeof event.call_id === "string" ? event.call_id : "";
    let args: Record<string, unknown> = {};
    if (typeof event.arguments === "string" && event.arguments.trim()) {
      try {
        const parsed = JSON.parse(event.arguments) as unknown;
        if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
      } catch {
        args = {};
      }
    }
    if (name && callId) {
      effects.push({ kind: "tool", name, callId, args });
      if (name === "opt_out" && !options?.optOutReview) {
        if (!next.goodbyeSent) next.skipPlaybackDones += 1;
        if (!next.optOut) {
          next.optOut = true;
          next.phase = "goodbye";
          next.hangupAfterPlayback = true;
        }
      }
      if (name === "transfer_to_human") {
        next.skipPlaybackDones += 1;
      }
      if (name === "end_call") {
        const waitForCaller = options?.mode === "personal" || options?.mode === "client_service";
        if (waitForCaller && !next.callerSpoke) {
          effects.push({
            kind: "system_line",
            text: "Ignored end_call because the other person has not spoken yet.",
          });
        } else {
          next.phase = "goodbye";
          next.hangupAfterPlayback = true;
          next.goodbyeSent = true;
        }
      }
    }
  }

  if (type === "response.done") {
    next.assistantSpeaking = false;
    if (next.phase === "disclosing") {
      next.phase = "live";
      if (options?.naturalTurns) effects.push({ kind: "opening_done" });
      else effects.push({ kind: "xai", body: continueAfterDisclosure(options?.mode ?? "lead", options?.answerNote) });
    } else if (next.fallbackContinue) {
      next.fallbackContinue = false;
      next.phase = "live";
      effects.push({ kind: "xai", body: continueAfterTransferFallback() });
    } else if (next.skipPlaybackDones > 0) {
      next.skipPlaybackDones -= 1;
    } else if (next.transferPending && !next.optOut) {
      next.transferPending = false;
      effects.push({ kind: "transfer_ready" });
    } else if (next.transferPending && next.optOut) {
      next.transferPending = false;
    } else if (next.hangupAfterPlayback && next.phase === "goodbye") {
      effects.push({ kind: "playback_finished" });
    }
  }

  if (type === "error" && next.phase !== "done") {
    const error = asRecord(event.error);
    const message = error && typeof error.message === "string" ? error.message : "xAI realtime error";
    if (!isBenignXaiError(message)) effects.push({ kind: "system_line", text: message });
  }

  return { state: next, effects };
}

/** μ-law 8 kHz, one byte per sample. Payload is the base64 media chunk from xAI. */
export function mulawDurationMs(base64Payload: string): number {
  const cleaned = base64Payload.replace(/\s/g, "");
  if (!cleaned) return 0;
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const bytes = Math.floor((cleaned.length * 3) / 4) - padding;
  if (bytes <= 0) return 0;
  return (bytes / 8000) * 1000;
}

export const DRAIN_PAD_MS = 3_000;
export const VOICEMAIL_DRAIN_MIN_MS = 45_000;

export function drainTimeoutMs(audioMs: number, minimumMs = VOICEMAIL_DRAIN_MIN_MS): number {
  const audio = Number.isFinite(audioMs) && audioMs > 0 ? audioMs : 0;
  return Math.max(Math.ceil(audio) + DRAIN_PAD_MS, minimumMs);
}

export function twilioOutboundMedia(streamSid: string, payload: string): string {
  return JSON.stringify({
    event: "media",
    streamSid,
    media: { payload },
  });
}

export function twilioClear(streamSid: string): string {
  return JSON.stringify({ event: "clear", streamSid });
}

export function twilioMark(streamSid: string, name: string): string {
  return JSON.stringify({ event: "mark", streamSid, mark: { name } });
}

export function xaiAppendAudio(payload: string): Record<string, unknown> {
  return { type: "input_audio_buffer.append", audio: payload };
}
