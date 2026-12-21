import "dotenv/config";
import http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import WebSocketImpl from "ws";
import {
  allowedCallerIds,
  dncTestAllowlist,
  applyAmdOverrides,
  applyRuntimeVoice,
  dialReadiness,
  bobFixes2Line,
  bobFixes4Line,
  bobFixes3Line,
  bobSmoothLine,
  bobBargeFixLine,
  ownerVoiceOpenerLine,
  phoneTreeTaskAnchorLine,
  phoneTreeRecordingFixLine,
  phoneTreePrefixGrowthLine,
  bargeFixParts,
  featureSwitchesLine,
  goodbyeGuardLine,
  loadAgentConfig,
  loadEnv,
} from "./config.js";
import { databasePath, Store } from "./db.js";
import { createLogger, maskPhone } from "./logger.js";
import { createNationalDncScrubber } from "./compliance/national-dnc.js";
import { createTwilioTelephony } from "./calls/twilio.js";
import type { Telephony } from "./calls/twilio.js";
import { CallService } from "./calls/service.js";
import { createApp } from "./http/app.js";
import { attachSockets } from "./http/upgrade.js";
import { attachTwilioStream, dialOpenerFor, humanClipsForCall } from "./voice/media-stream.js";
import { OpenerCache, xaiOpenerSynthesizer } from "./voice/fast-opener.js";
import { HumanClipBank } from "./voice/human-audio.js";
import type { JsonSocket } from "./voice/session.js";
import { attachPortalSocket, createPortalRuntime } from "./portal/routes.js";
import { roomToneLoop } from "./voice/ambience.js";
import { sceneLoop } from "./voice/ambience-presets.js";
import { SCENES } from "./voice/ambience-scenes.js";

const env = loadEnv(process.env);
const agent = applyRuntimeVoice(applyAmdOverrides(loadAgentConfig(env.AGENT_CONFIG_PATH), env), env);
const log = createLogger(env.LOG_LEVEL);
const store = new Store(databasePath(env.DATA_DIR));

const telephony: Telephony =
  env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN
    ? createTwilioTelephony(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN)
    : {
        async createCall() {
          throw new Error("Twilio credentials are not configured.");
        },
        async startRecording() {
          throw new Error("Twilio credentials are not configured.");
        },
        async hangup() {
          throw new Error("Twilio credentials are not configured.");
        },
        async updateTwiml() {
          throw new Error("Twilio credentials are not configured.");
        },
        async findCallerId() {
          throw new Error("Twilio credentials are not configured.");
        },
      };

const nationalDnc = createNationalDncScrubber({
  mode: env.NATIONAL_DNC_MODE,
  webhookUrl: env.NATIONAL_DNC_WEBHOOK_URL,
  webhookToken: env.NATIONAL_DNC_WEBHOOK_TOKEN,
});

for (const stale of store.listActiveCalls()) {
  if (stale.twilioCallSid) {
    void telephony.hangup(stale.twilioCallSid).catch(() => undefined);
  }
  store.updateCall(stale.id, {
    status: "failed",
    outcome: stale.outcome ?? "failed",
    error: "Server restarted while this call was open.",
    endedAt: new Date().toISOString(),
  });
  log.warn("closed call left open by a previous process", { callId: stale.id });
}

// BOB_AMBIENCE_ENABLED: the room tone, and with BOB_AMBIENCE_PRESETS_ENABLED each scene, is rendered once, now, rather
// than on the first call's stream (30 to 110 ms on the event loop, under every other call's 20 ms frames).
if (env.BOB_AMBIENCE_ENABLED) {
  roomToneLoop();
  if (env.BOB_AMBIENCE_PRESETS_ENABLED) for (const scene of SCENES) sceneLoop(scene);
}

// FAST_OPENER_ENABLED: each call's first line is rendered while it rings.
// BOB_BARGE_FIX_OPENER: a casual personal person call's templated first line is rendered the same way.
// OWNER_VOICE_OPENER_ENABLED: so is the scripted first line in the owner's own voice.
const openers =
  (env.FAST_OPENER_ENABLED || bargeFixParts(env)?.opener || env.OWNER_VOICE_OPENER_ENABLED) && env.XAI_API_KEY
    ? new OpenerCache(xaiOpenerSynthesizer(env.XAI_API_KEY), log)
    : null;
// BOB_HUMAN_ENABLED: the backchannels and fillers, rendered by xAI's text-to-speech in each voice while a call rings,
// once per voice for the life of the server.
const humanClips = env.BOB_HUMAN_ENABLED && env.XAI_API_KEY ? new HumanClipBank(xaiOpenerSynthesizer(env.XAI_API_KEY), log) : null;

const calls = new CallService({
  store,
  env,
  agent,
  telephony,
  nationalDnc,
  now: () => new Date(),
  log,
  onDialed:
    openers || humanClips
      ? (call) => {
          const opener = openers ? dialOpenerFor(call, agent, env) : null;
          if (opener) openers?.prepare(call.id, opener);
          const clips = humanClips ? humanClipsForCall(call, agent, env) : null;
          if (clips) humanClips?.prepare(clips.voice, "en", clips.register);
        }
      : undefined,
});

const portal = env.LIVE_PORTAL_ENABLED
  ? createPortalRuntime({ env, store, log, hangup: (callId, reason) => calls.hangupCall(callId, reason) })
  : null;
const app = createApp({ env, store, calls, portal });
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
attachSockets(server, { twilioWss: wss, portal: portal ? attachPortalSocket(portal) : null });

function openXai(url: string): JsonSocket {
  const socket = new WebSocketImpl(url, {
    headers: { Authorization: `Bearer ${env.XAI_API_KEY}` },
  });
  return {
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
    on: (event, listener) => {
      if (event === "message") {
        socket.on("message", (data: unknown) => listener(data));
        return;
      }
      if (event === "open") {
        socket.on("open", () => listener());
        return;
      }
      if (event === "close") {
        socket.on("close", (code: number, reason: Buffer) => listener(code, reason));
        return;
      }
      socket.on("error", (error: Error) => listener(error));
    },
  };
}

wss.on("connection", (socket: WebSocket) => {
  attachTwilioStream(socket, {
    store,
    service: calls,
    agent,
    env,
    log,
    openXai,
    portal: portal?.hub,
    takeover: portal?.board,
    soundboard: portal?.soundboard,
    openers,
    humanClips,
  });
});

if (env.TRANSCRIPT_RETENTION_DAYS) {
  const days = env.TRANSCRIPT_RETENTION_DAYS;
  const prune = () => {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const removed = store.pruneCallsBefore(cutoff);
    if (removed) log.info("pruned old calls", { removed, days });
  };
  prune();
  setInterval(prune, 6 * 60 * 60 * 1000).unref();
}

const ready = dialReadiness(env);
server.listen(env.PORT, () => {
  log.info("listening", {
    port: env.PORT,
    publicBaseUrl: env.PUBLIC_BASE_URL,
    nationalDnc: env.NATIONAL_DNC_MODE,
    dncTestAllowlist: dncTestAllowlist(env).map(maskPhone),
    callerId: env.TWILIO_FROM_NUMBER ? maskPhone(env.TWILIO_FROM_NUMBER) : "not-set",
    fallbackCallerId: env.TWILIO_FALLBACK_FROM_NUMBER ? maskPhone(env.TWILIO_FALLBACK_FROM_NUMBER) : "not-set",
    allowedCallerIds: allowedCallerIds(env).map(maskPhone),
    transferTo: env.TRANSFER_TO_NUMBER ? maskPhone(env.TRANSFER_TO_NUMBER) : "not-set",
    dialReady: ready.ok,
    missing: ready.missing,
    livePortal: env.LIVE_PORTAL_ENABLED,
  });
  log.info(env.VIETNAMESE_MODE_ENABLED ? "vietnamese mode on" : "vietnamese mode off", {
    vietnameseModeEnabled: env.VIETNAMESE_MODE_ENABLED,
  });
  log.info(env.CALLING_HOURS_ENFORCED ? "calling hours enforced" : "calling hours not enforced", {
    callingHoursEnforced: env.CALLING_HOURS_ENFORCED,
  });
  log.info(env.PHONE_TREE_CAP_ENFORCED ? "phone-tree daily cap enforced" : "phone-tree daily cap not enforced", {
    phoneTreeCapEnforced: env.PHONE_TREE_CAP_ENFORCED,
  });
  log.info(env.CALL_LENGTH_CAPS_ENFORCED ? "call length caps enforced" : "call length caps not enforced", {
    callLengthCapsEnforced: env.CALL_LENGTH_CAPS_ENFORCED,
    callHardMaxSeconds: env.CALL_HARD_MAX_SECONDS,
  });
  log.info(env.NATURAL_TURNS_ENABLED ? "natural turns on" : "natural turns off", {
    naturalTurnsEnabled: env.NATURAL_TURNS_ENABLED,
  });
  log.info(env.DTMF_OUT_OF_BAND_ENABLED ? "out-of-band phone-tree keys on" : "out-of-band phone-tree keys off", {
    dtmfOutOfBandEnabled: env.DTMF_OUT_OF_BAND_ENABLED,
  });
  log.info(env.PHONE_TREE_HOLD_FIX_ENABLED ? "phone-tree hold fix on" : "phone-tree hold fix off", {
    phoneTreeHoldFixEnabled: env.PHONE_TREE_HOLD_FIX_ENABLED,
  });
  log.info(env.MENU_TO_PERSON_FIX_ENABLED ? "phone-tree person after menu on" : "phone-tree person after menu off", {
    menuToPersonFixEnabled: env.MENU_TO_PERSON_FIX_ENABLED,
  });
  log.info(env.NO_SELF_INTRO_ENABLED ? "no self-intro on" : "no self-intro off", {
    noSelfIntroEnabled: env.NO_SELF_INTRO_ENABLED,
  });
  log.info(env.BOB_PERSONALITY_MIRROR_ENABLED ? "personality mirror on" : "personality mirror off", {
    bobPersonalityMirrorEnabled: env.BOB_PERSONALITY_MIRROR_ENABLED,
  });
  log.info(env.BOB_ATTITUDE_ENABLED ? "bob attitude on" : "bob attitude off", {
    bobAttitudeEnabled: env.BOB_ATTITUDE_ENABLED,
  });
  log.info(env.PERSONAL_SCOPE_FIX_ENABLED ? "personal scope fix on" : "personal scope fix off", {
    personalScopeFixEnabled: env.PERSONAL_SCOPE_FIX_ENABLED,
  });
  log.info(env.PERSONAL_OPT_OUT_REVIEW_ENABLED ? "personal opt-out review on" : "personal opt-out review off", {
    personalOptOutReviewEnabled: env.PERSONAL_OPT_OUT_REVIEW_ENABLED,
  });
  log.info(env.VOICE_KEYTERMS_ENABLED ? "voice keyterms on" : "voice keyterms off", {
    voiceKeytermsEnabled: env.VOICE_KEYTERMS_ENABLED,
  });
  log.info(`voice reasoning for role-play ${env.VOICE_REASONING_ROLEPLAY}`, {
    voiceReasoningRoleplay: env.VOICE_REASONING_ROLEPLAY,
  });
  log.info(env.BOB_HUMAN_ENABLED ? "bob human on" : "bob human off", {
    bobHumanEnabled: env.BOB_HUMAN_ENABLED,
    clipsRendered: Boolean(humanClips),
  });
  log.info(env.BOB_CALL_FIXES_ENABLED ? "bob call fixes on" : "bob call fixes off", {
    bobCallFixesEnabled: env.BOB_CALL_FIXES_ENABLED,
  });
  log.info(bobFixes2Line(env), {
    amdPersonalFixEnabled: env.AMD_PERSONAL_FIX_ENABLED,
    goalCompletionEnabled: env.GOAL_COMPLETION_ENABLED,
    attitudeJokePivotEnabled: env.ATTITUDE_JOKE_PIVOT_ENABLED,
    bobAmbienceEnabled: env.BOB_AMBIENCE_ENABLED,
    bobAmbienceLevelDb: env.BOB_AMBIENCE_LEVEL_DB,
    bobAmbiencePresetsEnabled: env.BOB_AMBIENCE_PRESETS_ENABLED,
  });
  log.info(bobFixes4Line(env), {
    personalPhoneTreeFixEnabled: env.PERSONAL_PHONE_TREE_FIX_ENABLED,
    personalFastOpenEnabled: env.PERSONAL_FAST_OPEN_ENABLED,
  });
  log.info(bobFixes3Line(env), {
    bobGroundingGuardEnabled: env.BOB_GROUNDING_GUARD_ENABLED,
    goodbyeLoopCapEnabled: env.GOODBYE_LOOP_CAP_ENABLED,
  });
  log.info(env.HIDDEN_CONTEXT_GUARD_ENABLED ? "hidden context guard on" : "hidden context guard off", {
    hiddenContextGuardEnabled: env.HIDDEN_CONTEXT_GUARD_ENABLED,
  });
  log.info(env.RECORD_FROM_ANSWER_ENABLED ? "recording from answer on" : "recording from answer off", {
    recordCalls: env.RECORD_CALLS,
    recordFromAnswerEnabled: env.RECORD_FROM_ANSWER_ENABLED,
  });
  log.info(env.HUMAN_STYLE_ENABLED ? "human style on" : "human style off", {
    humanStyleEnabled: env.HUMAN_STYLE_ENABLED,
  });
  log.info(env.PERSONAL_CASUAL_ENABLED ? "casual personal calls on" : "casual personal calls off", {
    personalCasualEnabled: env.PERSONAL_CASUAL_ENABLED,
    personalOpenerSelfId: env.PERSONAL_OPENER_SELF_ID,
  });
  log.info(env.BOB_STYLE_V2_ENABLED ? "bob style v2 on" : "bob style v2 off", {
    bobStyleV2Enabled: env.BOB_STYLE_V2_ENABLED,
  });
  log.info(env.NO_HANGUP_MIDSPEECH_ENABLED ? "goodbye waits for the callee on" : "goodbye waits for the callee off", {
    noHangupMidspeechEnabled: env.NO_HANGUP_MIDSPEECH_ENABLED,
  });
  log.info(goodbyeGuardLine(env), {
    goodbyeGuardV2Enabled: env.GOODBYE_GUARD_V2_ENABLED,
    noHangupMidspeechEnabled: env.NO_HANGUP_MIDSPEECH_ENABLED,
  });
  log.info("latency switches", {
    latencyTraceEnabled: env.LATENCY_TRACE_ENABLED,
    fastHandbackEnabled: env.FAST_HANDBACK_ENABLED,
    fastBargeEnabled: env.FAST_BARGE_ENABLED,
    fastOpenerEnabled: env.FAST_OPENER_ENABLED,
    viLanguageLockEnabled: env.VI_LANGUAGE_LOCK_ENABLED,
    replyDedupEnabled: env.REPLY_DEDUP_ENABLED,
  });
  log.info(bobSmoothLine(env), { bobSmoothEnabled: env.BOB_SMOOTH_ENABLED, naturalTurnsEnabled: env.NATURAL_TURNS_ENABLED });
  log.info(bobBargeFixLine(env), { bobBargeFixEnabled: env.BOB_BARGE_FIX_ENABLED });
  log.info(ownerVoiceOpenerLine(env), { ownerVoiceOpenerEnabled: env.OWNER_VOICE_OPENER_ENABLED });
  log.info(phoneTreeTaskAnchorLine(env), { phoneTreeTaskAnchorEnabled: env.PHONE_TREE_TASK_ANCHOR_ENABLED });
  log.info(phoneTreeRecordingFixLine(env), { phoneTreeRecordingFixEnabled: env.PHONE_TREE_RECORDING_FIX_ENABLED });
  log.info(phoneTreePrefixGrowthLine(env), { phoneTreePrefixGrowthEnabled: env.PHONE_TREE_PREFIX_GROWTH_ENABLED });
  // The switches to check first after a deploy, on one line.
  log.info(featureSwitchesLine(env));
  if (env.API_AUTH_TOKEN.length < 24) {
    log.warn("API_AUTH_TOKEN is shorter than 24 characters");
  }
  if (!ready.ok) {
    log.warn("dialing disabled until missing configuration is set", { missing: ready.missing });
  }
});
