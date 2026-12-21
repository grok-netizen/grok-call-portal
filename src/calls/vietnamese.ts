import type { AgentConfig, AppEnv } from "../config.js";
import { DEFAULT_PERSONAL_PERSONA_NAME, voiceKind } from "../config.js";
import type { CallRecord } from "../db.js";
import type { SpeechGuards } from "../voice/protocol.js";
import { OUTPUT_LANGUAGE_BLOCK } from "../voice/vi-lock.js";
import { vietnameseScreenerMessageIsIntroduction } from "../voice/screener-vi.js";
import { assistantClaimedHumanVi, foldVi, stripRecordingNoticeVi } from "../compliance/phrases-vi.js";
import { callsForOwner, isVoiceName, personalDisclosure, personalScreenerProblem, sanitizePersonalName } from "./personal.js";
import { stripRecordingNotice } from "./recording.js";

// Vietnamese mode. With VIETNAMESE_MODE_ENABLED anything but "true", every function here leaves
// the call exactly as it was. With it on, a call whose language is Vietnamese speaks Southern
// (Sài Gòn) Vietnamese: the default lines below replace the English ones, the prompt gets the
// dialect block, and the Vietnamese compliance checks run with the English ones.

type Switch = Pick<AppEnv, "VIETNAMESE_MODE_ENABLED">;
type ViCall = Pick<CallRecord, "callType" | "language" | "voice" | "onBehalfOf" | "callMode">;

export const VIETNAMESE_LANGUAGE_HINT = "vi";
/** Business calls only (lead and client service), and only while RECORD_CALLS is on. Never on a personal call. */
export const VIETNAMESE_RECORDING_NOTICE = "Cuộc gọi này có thể được ghi âm.";

export function vietnameseModeOn(env: Switch): boolean {
  return env.VIETNAMESE_MODE_ENABLED === true;
}

const VIETNAMESE_NAMES = new Set(["vietnamese", "vi", "vi-vn", "tieng viet"]);

/** Vietnamese, vi, vi-VN, tiếng Việt, or tieng viet, in any case and with or without accents. */
export function isVietnamese(language: string | null | undefined): boolean {
  return Boolean(language) && VIETNAMESE_NAMES.has(foldVi(language ?? ""));
}

export function speaksVietnamese(env: Switch, language: string | null | undefined): boolean {
  return vietnameseModeOn(env) && isVietnamese(language);
}

/** The Vietnamese line on a call in Vietnamese mode. Otherwise the English line, unchanged. */
export function pick(env: Switch, language: string | null | undefined, enLine: string, viLine: (en: string) => string): string {
  return speaksVietnamese(env, language) ? viLine(enLine) : enLine;
}

/** Lead calls take a language only with the switch on, checked like a personal call's. Off, it is ignored as before. */
export function parseLeadLanguage(
  env: Switch,
  value: unknown,
): { ok: true; language: string | null } | { ok: false; message: string } {
  if (!vietnameseModeOn(env)) return { ok: true, language: null };
  const language = typeof value === "string" && value.trim() ? sanitizePersonalName(value, 32) : null;
  if (language && !/^[A-Za-z][A-Za-z -]{0,31}$/.test(language) && !isVietnamese(language)) {
    return { ok: false, message: "Language must be a short name, such as en or Spanish." };
  }
  return { ok: true, language };
}

/** With the switch on, a greeting or a voicemail cannot claim in Vietnamese to be a person either. */
export function vietnameseScriptProblem(env: Switch, greeting: string | null, voicemail: string | null): string | null {
  if (!vietnameseModeOn(env)) return null;
  if (greeting && assistantClaimedHumanVi(greeting)) return "The greeting cannot claim or imply this is a human.";
  if (voicemail && assistantClaimedHumanVi(voicemail)) return "The voicemail message cannot claim or imply this is a human.";
  return null;
}

/** "em là Alex", "tôi là the owner", "đây là the owner": the line introduces itself as one of these names. */
function introducesAsVi(text: string, names: string[]): boolean {
  const said = ` ${foldVi(text).replace(/[^a-z0-9]+/g, " ").trim()} `;
  return names.some((name) => {
    const who = foldVi(name).replace(/[^a-z0-9]+/g, " ").trim();
    return who !== "" && new RegExp(` (?:em|toi|tui|minh|day) la (?:anh |chi |ong |ba |co |chu )?(?:mr )?${who} `).test(said);
  });
}

/**
 * In Vietnamese mode a screener_message that reads as an introduction in Vietnamese is spoken as-is too
 * (vietnameseScreenerLine), so it gets personalScreenerProblem and the same checks in Vietnamese. Null
 * otherwise, and always with the switch off or on a call that is not in Vietnamese. `asIs` is a casual call
 * (PERSONAL_CASUAL_ENABLED), where every screener_message is spoken as-is.
 */
export function vietnamesePersonalScreenerProblem(
  env: Switch,
  language: string | null | undefined,
  message: string | null,
  onBehalfOf: string,
  persona: string,
  asIs = false,
): string | null {
  if (!message || !speaksVietnamese(env, language)) return null;
  if (!asIs && !vietnameseScreenerMessageIsIntroduction(message, persona)) return null;
  const english = personalScreenerProblem(message, onBehalfOf, persona, asIs);
  if (english) return english;
  if (assistantClaimedHumanVi(message)) return "The screener message cannot claim or imply this is a human.";
  if (introducesAsVi(message, [sanitizePersonalName(onBehalfOf) || "The owner", "The owner", "Owner"])) {
    return "The screener message cannot claim to be the owner or the person it calls for.";
  }
  const name = sanitizePersonalName(persona, 40) || DEFAULT_PERSONAL_PERSONA_NAME;
    return null;
}


/** A lead Open: line that claims in Vietnamese to be a person is not used, like one that fails the English checks. */
export function vietnameseLeadOpener(env: Switch, opener: string | null): string | null {
  return opener && vietnameseScriptProblem(env, opener, null) ? null : opener;
}

/** With the switch on, a Vietnamese recording sentence is removed, as the English one already is. */
export function stripVietnameseNotice<T extends string | null>(env: Switch, text: T): T {
  return (vietnameseModeOn(env) && text ? stripRecordingNoticeVi(text) : text) as T;
}

export interface VietnameseLines {
  /** Replaces the default English opener. An explicit greeting is kept. */
  opener: string;
  /** Said after the opener on a recorded business call. Null on personal calls. */
  notice: string | null;
  /** Lead and client service. */
  business: boolean;
  goodbyeOptOut: string;
  humanCorrection: string;
  priceCorrection: string;
  sensitiveCorrection: string;
  numberCorrection: string;
  transferFallback: string;
  /** Vietnamese for the exact English answers in the prompt. */
  answers: string[];
  /** Asked who or what it is: an AI assistant, and who it calls for. Never a bare "Dạ". */
  identity: string;
  /** Personal calls: what it says instead of promising or agreeing to anything for them. Null on business calls. */
  passOn: string | null;
  phoneTree: boolean;
}

function introducedName(line: string): string | null {
  return line.match(/\bthis is (\p{Lu}[\p{L}'’-]*)/u)?.[1] ?? null;
}

/** "anh the owner", unless the name already has a title. */
function titled(name: string): string {
  return /^(?:mr|mrs|ms|miss|dr|anh|chị|cô|chú|ông|bà|bác)(?:[.\s]|$)/i.test(name) ? name : `anh ${name}`;
}

function transferFallback(english: string): string {
  const who = english.match(/^\s*(.{1,40}?)\s+(?:is|are)\s+not\s+available\b/i)?.[1];
  return who
    ? `Dạ, bây giờ ${who} chưa nghe máy được. Em có thể hẹn giờ để gọi lại cho anh chị nha.`
    : "Dạ, bây giờ chưa có ai nghe máy được. Em có thể hẹn giờ để gọi lại cho anh chị nha.";
}

/** The line said while a live transfer dials, from the English one: "Great, let me connect you with the owner now." */
export function vietnameseTransferAnnouncement(english: string): string {
  const who = english.match(/\bconnect you (?:with|to) (.{1,40}?)(?:\s+(?:right\s+)?now\b|[,.!?]|$)/i)?.[1];
  return who
    ? `Dạ được, để em nối máy cho anh chị nói chuyện với ${who} liền, chờ em chút xíu nha.`
    : "Dạ được, để em nối máy cho anh chị liền, chờ em chút xíu nha.";
}

function selectedVoice(call: ViCall, agent: AgentConfig): string {
  return call.voice && isVoiceName(call.voice) ? call.voice : agent.voice;
}

function principal(call: ViCall): string {
  return sanitizePersonalName(call.onBehalfOf ?? "The owner") || "The owner";
}

/** The call's Vietnamese lines. Null unless the switch is on and the call's language is Vietnamese. */
export function vietnameseLines(
  call: ViCall,
  agent: AgentConfig,
  env: Pick<AppEnv, "VIETNAMESE_MODE_ENABLED" | "PERSONAL_PERSONA_NAME" | "PERSONAL_ON_BEHALF_OF" | "RECORD_CALLS">,
): VietnameseLines | null {
  if (!speaksVietnamese(env, call.language)) return null;
  const agency = agent.agencyName;
  const kind = voiceKind(selectedVoice(call, agent));
  const notice = env.RECORD_CALLS ? VIETNAMESE_RECORDING_NOTICE : null;
  const shared = {
    priceCorrection: `Dạ, em xin nói lại cho đúng: em hông báo giá được. Một agent có giấy phép bên ${agency} sẽ nói chuyện về giá với anh chị nha.`,
    sensitiveCorrection: `Dạ, em xin nói lại cho đúng: em hông đọc số tài khoản ngân hàng, routing number, ngày sinh, số VIN, hay địa chỉ nhà đầy đủ được. Anh chị gọi ${agency} ở số 555-0100 nha.`,
    numberCorrection: "Dạ xin lỗi, em hông đọc số đó ra được.",
    transferFallback: transferFallback(agent.transfer.fallbackMessage),
    phoneTree: call.callMode === "phone_tree",
  };
  if (call.callType === "personal") {
    const name = principal(call);
    const persona = sanitizePersonalName(env.PERSONAL_PERSONA_NAME, 40) || DEFAULT_PERSONAL_PERSONA_NAME;
    const goodbyeOptOut = `Dạ em hiểu rồi. Em sẽ hông gọi lại số này cho ${name} nữa. Chào anh chị nha.`;
    // The voice is the owner's, the default on_behalf_of. For anyone else, say whose voice it is.
    const owner = name.toLowerCase() === (env.PERSONAL_ON_BEHALF_OF || agent.personal.onBehalfOf || "The owner").toLowerCase();
    // The owner is anh, and ảnh after that. Anyone else is named again, since their title is not known.
    const passOn = owner
      ? `Dạ, để em nhắn lại ${titled(name)}, ảnh sẽ gọi lại cho mình nha.`
      : `Dạ, để em nhắn lại ${name}, ${name} sẽ gọi lại cho mình nha.`;
    if (kind === "owner_clone" && !owner) {
      const assistant = `em là ${persona}, trợ lý AI gọi giùm cho ${name}`;
      const honest = `Dạ hông, ${assistant}, dùng giọng của the owner. Em hông phải ảnh, cũng hông phải người thật.`;
      return {
        ...shared,
        opener: `Dạ chào anh chị, ${assistant}. Em dùng giọng của the owner, chứ em hông phải ảnh nha.`,
        identity: `Dạ, ${assistant}, dùng giọng của the owner.`,
        passOn,
        notice: null,
        business: false,
        goodbyeOptOut,
        humanCorrection: honest,
        answers: [
          `Asked if you are a real person, a human, ${name}, or the owner: "${honest}"`,
          `Asked if you are an AI, a bot, a robot, or automated: "Dạ đúng rồi, ${assistant}, dùng giọng của the owner."`,
          `Asked if this is a recording: "Dạ hông, em hông phải ghi âm. ${assistant.replace(/^em/, "Em")}."`,
        ],
      };
    }
    if (kind === "owner_clone") {
      const his = `em là ${persona}, trợ lý AI của ${titled(name)}`;
      const honest = `Dạ hông, ${his}, dùng giọng của ảnh. Em hông phải ảnh.`;
      return {
        ...shared,
        opener: `Dạ chào anh chị, ${his}. Em dùng giọng của ảnh, chứ em hông phải ảnh nha.`,
        identity: `Dạ, ${his}, dùng giọng của ảnh.`,
        passOn,
        notice: null,
        business: false,
        goodbyeOptOut,
        humanCorrection: honest,
        answers: [
          `Asked if you are a real person, a human, or ${name}: "${honest}"`,
          `Asked if you are an AI, a bot, a robot, or automated: "Dạ đúng rồi, ${his}, dùng giọng của ảnh."`,
          `Asked if this is a recording: "Dạ hông, em hông phải ghi âm. ${his.replace(/^em/, "Em")}."`,
        ],
      };
    }
    const assistant = `em là trợ lý AI gọi giùm cho ${name}`;
    const honest = `Dạ hông, ${assistant}, chứ hông phải người thật.`;
    return {
      ...shared,
      opener: `Dạ chào anh chị, em là ${persona}, trợ lý AI gọi giùm cho ${name}.`,
      identity: `Dạ, em là ${persona}, trợ lý AI gọi giùm cho ${owner ? titled(name) : name}.`,
      passOn,
      notice: null,
      business: false,
      goodbyeOptOut,
      humanCorrection: honest,
      answers: [
        `Asked if you are a real person or a human: "${honest}"`,
        `Asked if you are an AI, a bot, a robot, or automated: "Dạ đúng rồi, ${assistant}."`,
        `Asked if this is a recording: "Dạ hông, em hông phải ghi âm. Em là trợ lý AI gọi giùm cho ${name}."`,
        `Asked if you are ${name}: "Dạ hông, em là ${persona}, trợ lý AI gọi giùm cho ${name}."`,
        `Asked which one you are: "Dạ, ${assistant}."`,
      ],
    };
  }
  const goodbyeOptOut = `Dạ em hiểu rồi. ${agency} sẽ hông gọi số này nữa. Chào anh chị nha.`;
  if (call.callType === "client_service") {
    // As in English since #15: the caller's AI assistant, not the super-intelligent robot.
    const assistant = `trợ lý AI của ${agency}`;
    if (kind === "owner_clone") {
      const honest = "Dạ, em là trợ lý AI của the owner, dùng giọng của ảnh. Em hông phải ảnh.";
      return {
        ...shared,
        opener: `Dạ chào anh chị, em là ${assistant}, gọi thay mặt cho the owner. Em dùng giọng của ảnh, chứ em hông phải ảnh nha.`,
        identity: "Dạ, em là trợ lý AI của the owner, dùng giọng của ảnh.",
        passOn: null,
        notice,
        business: true,
        goodbyeOptOut,
        humanCorrection: honest,
        answers: [
          `Asked if you are a person, a human, real, or the owner: "${honest}"`,
          `Asked if you are a robot, an AI, or automated: "Dạ đúng rồi, em là trợ lý AI của the owner, dùng giọng của ảnh."`,
        ],
      };
    }
    const name = null;
    const honest = `Dạ hông, em là ${assistant}, chứ hông phải người thật.`;
    return {
      ...shared,
      opener: `Dạ chào anh chị, em là ${name ? `${name}, ` : ""}${assistant}.`,
      identity: `Dạ, em là ${name ? `${name}, ` : ""}${assistant}.`,
      passOn: null,
      notice,
      business: true,
      goodbyeOptOut,
      humanCorrection: honest,
      answers: [
        `Asked if you are a person, a human, or real: "${honest}"`,
        `Asked if you are a robot, an AI, automated, or a computer: "Dạ đúng rồi, em là ${assistant}."`,
      ],
    };
  }
  const name = introducedName(agent.disclosure);
  const self = name ? `em là ${name}, trợ lý AI` : "em là trợ lý AI";
  return {
    ...shared,
    opener: `Dạ chào anh chị, ${self} gọi thay mặt cho ${agency}, Em hông phải người thật nha.`,
    identity: `Dạ, ${self} gọi thay mặt cho ${agency}.`,
    passOn: null,
    notice,
    business: true,
    goodbyeOptOut: `Dạ em hiểu rồi. Em sẽ xóa số này và ${agency} sẽ hông gọi lại nữa. Chào anh chị nha.`,
    humanCorrection: `Dạ, em xin nói lại cho đúng: em là trợ lý AI gọi cho ${agency}, em hông phải người thật.`,
    answers: [
      `Asked if you are a human, a robot, a recording, or a real person: "Dạ, ${self} của ${agency}, chứ hông phải người thật."`,
    ],
  };
}


/** BOB_STYLE_V2_ENABLED: every Vietnamese call stays in Vietnamese. A personal call also gets Bob's own lines. */
export interface VietnameseStyle {
  /** Bob's name, and whom he calls for as he says it, such as anh the owner. Null on business calls. */
  personal: { persona: string; who: string } | null;
}

export function vietnameseStyle(call: ViCall, env: Pick<AppEnv, "PERSONAL_PERSONA_NAME">): VietnameseStyle {
  if (call.callType !== "personal") return { personal: null };
  const name = principal(call);
  // The owner, under any of his names, is anh the owner, as the English business opener calls him the owner. Anyone else is named as
  // given, since their title is not known.
  const persona = sanitizePersonalName(env.PERSONAL_PERSONA_NAME, 40) || DEFAULT_PERSONAL_PERSONA_NAME;
  return { personal: { persona, who: callsForOwner(name) ? titled(name) : name } };
}

/** Added to the live prompt of a call in Vietnamese mode, on every voice. `style` is BOB_STYLE_V2_ENABLED. */
export function southernVietnameseBlock(lines: VietnameseLines, style?: VietnameseStyle | null): string {
  const bob = style?.personal ?? null;
  return [
    "# Vietnamese, Southern (Sài Gòn)",
    "These rules add to the rules above. They change how you speak, not who you are.",
    "- Speak Vietnamese with a Southern (Sài Gòn) accent and Southern words, the way Vietnamese-Americans in Houston talk.",
    "- Use Southern words where they are natural: dạ as a polite acknowledgement (never as agreement, a promise, or an answer to who or what you are), vô (not vào), hông or hổng for a casual không, ba má (not bố mẹ), nè, nha, hen, được hông, tụi em or tụi tui, rồi, hả, thiệt, and bển for bên đó.",
    '- Do not default to Northern forms: vâng, vào, bố mẹ, "không ạ", ạ at the end of every sentence, or chúng tôi in casual talk.',
    "- Address people politely by age and context: anh, chị, cô, chú, bác, or con or em when that fits. Call yourself em with adults, and tui only if they are clearly casual. When you are not sure, say anh or chị.",
    "- English insurance words are fine and natural: policy, premium, deductible, renewal, claim, auto, home, quote.",
    "- Keep sentences short and warm. Do not translate names.",
    // BOB_STYLE_V2_ENABLED: an English-sounding "Hello?" is not a reason to leave Vietnamese. Asked for English, or
    // asked in English whether this is an AI, the answer is still one they understand.
    ...(style
      ? [
          '- Stay in Vietnamese for the whole call. Switch to English only if they ask for English, or speak full English sentences for two turns in a row. "Hello?" or "Alo?" is not English; answer in Vietnamese. If they ask in English whether you are an AI or a person, answer that in English.',
        ]
      : []),
    lines.business
      ? "- If they ask for English, switch to English, and first say once in English that you are an AI assistant calling for the caller."
      : "- If they ask for English, switch to English.",
    "- You are still an AI assistant. Never say you are a person, in English or in Vietnamese.",
    // Calls 9c4471ce and 8268a007: asked who or what it was, the call answered a bare "Dạ".
    `- Whenever they ask who or what you are, why you call for someone, or whether you are a person, say clearly that you are an AI assistant and who you call for, such as "${lines.identity}" A bare "Dạ" or "Dạ vâng" is never an answer to those questions.`,
    // BOB_STYLE_V2_ENABLED: "Em tên gì?" is a name question, so it gets its own answer, and family get plain talk.
    ...(bob
      ? [
          `- "Em tên gì?" → "Dạ em là ${bob.persona}, AI của ${bob.who}." Stay in Vietnamese.`,
          '- With family, be warm and plain. Don\'t call yourself "trợ lý", except in the exact answers about being an AI. Don\'t overpraise ("tuyệt vời", "giỏi lắm"). Never guess their opinions, votes, or plans; ask openly or just acknowledge ("Dạ bác bỏ rồi hả, hay quá").',
        ]
      : []),
    // The personal prompt's rule against committing for the person it calls for, said in Vietnamese.
    ...(lines.passOn
      ? [
          bob
            ? `- Never promise anything for ${bob.who} (hứa, đồng ý, nhận lời, hẹn), even small favors or visits. If they ask for something, say only once, at most, that you will tell ${bob.who}, such as "Dạ, để em nhắn lại ${bob.who} nha."`
            : `- Never promise, agree to, accept, or schedule anything for the person you call for, in Vietnamese either (hứa, đồng ý, nhận lời, hẹn), even small favors or visits. Say you will pass it on, such as "${lines.passOn}"`,
        ]
      : []),
    // #14's rule for personal calls, with the Vietnamese words for a lawyer and a law firm.
    ...(lines.business
      ? []
      : [
          "- Never say or imply in Vietnamese either that you or the person you call for is a lawyer, a law firm, or a legal representative (luật sư, văn phòng luật, công ty luật, hãng luật, người đại diện pháp lý). As in English, you may say they will pass this to their own lawyer (luật sư của họ).",
        ]),
    // The natural-turns and conversational-style blocks come after this one and give English examples.
    "- When a rule above or below gives English words or an exact English sentence to say, say it in Southern Vietnamese with the same meaning, unless the rule says to use English.",
    ...lines.answers.map((answer) => `  - ${answer}`),
    ...(lines.phoneTree
      ? [
          "- On a phone menu that offers languages, choose Vietnamese (tiếng Việt) with send_digits.",
          "- Never pick or say a lawyer or law-firm option in a Vietnamese menu either, such as luật sư, văn phòng luật, công ty luật, or hãng luật.",
        ]
      : []),
  ].join("\n");
}

function englishOpener(call: ViCall, agent: AgentConfig, env: Pick<AppEnv, "PERSONAL_PERSONA_NAME">): string {
  if (call.callType === "personal") return personalDisclosure(principal(call), env.PERSONAL_PERSONA_NAME);
  if (call.callType === "client_service") return "";
  return agent.disclosure;
}

/**
 * The live agent for a call, after the English one is built. Off, it is returned unchanged. On, a
 * Vietnamese recording sentence is dropped from the opener. On a Vietnamese call, the default
 * opener, the opt-out goodbye, and the transfer fallback are the Vietnamese lines, business calls
 * add the Vietnamese recording notice, and the prompt ends with the dialect block. Voicemail and
 * whisper sessions are not built here, so they stay as they were.
 */
export function vietnameseLiveAgent(
  live: AgentConfig,
  input: { call: ViCall & Pick<CallRecord, "greeting">; agent: AgentConfig; env: AppEnv },
): AgentConfig {
  if (!vietnameseModeOn(input.env)) return live;
  const lines = vietnameseLines(input.call, input.agent, input.env);
  const english = englishOpener(input.call, input.agent, input.env);
  const explicit = (input.call.greeting?.trim() || english) !== english;
  const stripped = stripRecordingNoticeVi(live.disclosure);
  // Like an English greeting, one that is too short once the notice is gone gives way to the default.
  const kept = stripped.length >= 8 ? stripped : null;
  if (!lines) {
    if (stripped === live.disclosure) return live;
    return { ...live, disclosure: kept ?? stripRecordingNotice(english, input.env.RECORDING_NOTICE) };
  }
  const opener = explicit && kept ? kept : lines.opener;
  // VI_LANGUAGE_LOCK_ENABLED: the session's output language, last.
  const lock = input.env.VI_LANGUAGE_LOCK_ENABLED ? `\n\n${OUTPUT_LANGUAGE_BLOCK}` : "";
  return {
    ...live,
    disclosure: lines.notice ? `${opener} ${lines.notice}` : opener,
    goodbyeOptOut: lines.goodbyeOptOut,
    transfer: { ...live.transfer, fallbackMessage: lines.transferFallback },
    instructions: `${live.instructions}\n\n${southernVietnameseBlock(
      lines,
      input.env.BOB_STYLE_V2_ENABLED ? vietnameseStyle(input.call, input.env) : null,
    )}${lock}`,
  };
}

/**
 * Vietnamese corrections and checks on a call in Vietnamese mode. Otherwise the guards, unchanged. languageLock is
 * VI_LANGUAGE_LOCK_ENABLED, which only a Vietnamese call gets.
 */
export function vietnameseGuards(
  lines: VietnameseLines | null,
  guards: SpeechGuards | undefined,
  languageLock = false,
): SpeechGuards | undefined {
  if (!lines) return guards;
  return {
    ...guards,
    vietnamese: true,
    ...(languageLock ? { languageLock: true } : {}),
    humanCorrection: lines.humanCorrection,
    priceCorrection: lines.priceCorrection,
    sensitiveCorrection: lines.sensitiveCorrection,
    numberCorrection: lines.numberCorrection,
  };
}
