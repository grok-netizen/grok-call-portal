import twilio from "twilio";
import type { MachineDetectionMode } from "./amd.js";
import { findAccountCallerId, type CallerIdListing } from "./caller-id.js";

export interface CreateCallRequest {
  to: string;
  from: string;
  url: string;
  statusCallback: string;
  timeoutSeconds: number;
  /** Carrier-side cap, seconds. Set on a phone-tree call so a stuck session still ends. */
  timeLimit?: number;
  /** Omitted on a phone-tree call so Twilio does not run answering-machine detection. */
  machineDetection?: MachineDetectionMode;
  asyncAmd?: boolean;
  asyncAmdStatusCallback?: string;
  machineDetectionTimeout?: number;
  machineDetectionSpeechThreshold?: number;
  machineDetectionSpeechEndThreshold?: number;
  machineDetectionSilenceTimeout?: number;
  record?: boolean;
  recordingChannels?: "mono" | "dual";
  recordingStatusCallback?: string;
}

/** RECORD_FROM_ANSWER_ENABLED: a recording started through the REST API on a call that is already up. */
export interface StartRecordingRequest {
  recordingChannels: "mono" | "dual";
  recordingStatusCallback: string;
}

export interface Telephony {
  createCall(request: CreateCallRequest): Promise<{ sid: string }>;
  /** Records the call from now until it ends, both tracks, untrimmed. */
  startRecording(callSid: string, request: StartRecordingRequest): Promise<{ sid: string }>;
  hangup(callSid: string): Promise<void>;
  updateTwiml(callSid: string, twiml: string): Promise<void>;
  /** Where Twilio lists this E.164 number on the account. Null when it is neither an owned number nor a verified caller ID. */
  findCallerId(phone: string): Promise<CallerIdListing | null>;
}

export function createTwilioTelephony(accountSid: string, authToken: string): Telephony {
  const client = twilio(accountSid, authToken);
  return {
    async createCall(request: CreateCallRequest) {
      const call = await client.calls.create({
        to: request.to,
        from: request.from,
        url: request.url,
        method: "POST",
        statusCallback: request.statusCallback,
        statusCallbackMethod: "POST",
        statusCallbackEvent: ["initiated", "ringing", "answered", "completed"],
        ...(request.machineDetection
          ? {
              machineDetection: request.machineDetection,
              asyncAmd: request.asyncAmd ? ("true" as const) : ("false" as const),
              ...(request.asyncAmd
                ? {
                    asyncAmdStatusCallback: request.asyncAmdStatusCallback,
                    asyncAmdStatusCallbackMethod: "POST" as const,
                    machineDetectionTimeout: request.machineDetectionTimeout,
                    machineDetectionSpeechThreshold: request.machineDetectionSpeechThreshold,
                    machineDetectionSpeechEndThreshold: request.machineDetectionSpeechEndThreshold,
                    machineDetectionSilenceTimeout: request.machineDetectionSilenceTimeout,
                  }
                : {}),
            }
          : {}),
        timeout: request.timeoutSeconds,
        ...(request.timeLimit ? { timeLimit: request.timeLimit } : {}),
        ...(request.record
          ? {
              record: true,
              recordingChannels: request.recordingChannels ?? "dual",
              recordingStatusCallback: request.recordingStatusCallback,
              recordingStatusCallbackMethod: "POST" as const,
              recordingStatusCallbackEvent: ["in-progress", "completed", "absent"],
            }
          : {}),
      });
      return { sid: call.sid };
    },
    async startRecording(callSid: string, request: StartRecordingRequest) {
      const recording = await client.calls(callSid).recordings.create({
        recordingChannels: request.recordingChannels,
        recordingTrack: "both",
        // Leading quiet is part of what AMD judges, and the tail is the end of the message. Keep both.
        trim: "do-not-trim",
        recordingStatusCallback: request.recordingStatusCallback,
        recordingStatusCallbackMethod: "POST",
        recordingStatusCallbackEvent: ["in-progress", "completed", "absent"],
      });
      return { sid: recording.sid };
    },
    async hangup(callSid: string) {
      await client.calls(callSid).update({ status: "completed" });
    },
    async updateTwiml(callSid: string, twiml: string) {
      await client.calls(callSid).update({ twiml });
    },
    findCallerId(phone: string) {
      return findAccountCallerId(client, phone);
    },
  };
}

export function streamUrl(publicBaseUrl: string): string {
  const url = new URL(publicBaseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/twilio/stream";
  url.search = "";
  url.hash = "";
  return url.toString();
}
