import http from "node:http";
import type { AddressInfo } from "node:net";
import { applyAmdOverrides, applyRuntimeVoice, loadAgentConfig, loadEnv, type AgentConfig, type AppEnv } from "../src/config.js";
import { Store, type CallRecord } from "../src/db.js";
import { createLogger, type Logger } from "../src/logger.js";
import { createNationalDncScrubber, type NationalDncScrubber } from "../src/compliance/national-dnc.js";
import { CallService } from "../src/calls/service.js";
import type { CallerIdListing } from "../src/calls/caller-id.js";
import type { CreateCallRequest, StartRecordingRequest, Telephony } from "../src/calls/twilio.js";
import { createApp } from "../src/http/app.js";
import type { RecordingMedia } from "../src/calls/recording.js";

export function quietLog(): Logger {
  return createLogger("error");
}

export function testEnv(overrides: NodeJS.ProcessEnv = {}): AppEnv {
  return loadEnv({
    API_AUTH_TOKEN: "test-token-value-123456",
    PUBLIC_BASE_URL: "https://calls.example.com",
    XAI_API_KEY: "xai-test",
    TWILIO_ACCOUNT_SID: "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    TWILIO_AUTH_TOKEN: "twilio-test-token",
    TWILIO_FROM_NUMBER: "+17135550000",
    TWILIO_FALLBACK_FROM_NUMBER: "+17135551111",
    NATIONAL_DNC_MODE: "off",
    TWILIO_VALIDATE_SIGNATURES: "true",
    CALLER_ID_FALLBACK_ON_21210: "true",
    ...overrides,
  });
}

export function testAgent(env: AppEnv = testEnv()): AgentConfig {
  return applyRuntimeVoice(applyAmdOverrides(loadAgentConfig("config/agent.json"), env), env);
}

export interface FakeTelephony extends Telephony {
  requests: CreateCallRequest[];
  hangups: string[];
  updates: { sid: string; twiml: string }[];
  failCodes: number[];
  /** When set, a failed dial throws this message instead of "Twilio <code>". */
  failMessage: string | null;
  updateError: string | null;
  /** The account's own numbers and verified caller IDs, as findCallerId reports them. */
  callerIds: Map<string, CallerIdListing>;
  /** Every number findCallerId was asked about, in order. */
  lookups: string[];
  /** When set, the next findCallerId throws this message. */
  lookupError: string | null;
  /** Every startRecording, in order, refused ones included. */
  recordingStarts: { callSid: string; request: StartRecordingRequest }[];
  /** Each entry makes the next startRecording throw it. */
  recordingFailures: string[];
  /** Every Telephony method called, in order. */
  ops: string[];
}

export function fakeTelephony(): FakeTelephony {
  const requests: CreateCallRequest[] = [];
  const hangups: string[] = [];
  const updates: { sid: string; twiml: string }[] = [];
  const failCodes: number[] = [];
  const lookups: string[] = [];
  const recordingStarts: { callSid: string; request: StartRecordingRequest }[] = [];
  const recordingFailures: string[] = [];
  const ops: string[] = [];
  const telephony: FakeTelephony = {
    requests,
    hangups,
    updates,
    failCodes,
    failMessage: null,
    updateError: null,
    callerIds: new Map(),
    lookups,
    lookupError: null,
    recordingStarts,
    recordingFailures,
    ops,
    async createCall(request) {
      ops.push("createCall");
      requests.push(request);
      const code = failCodes.shift();
      if (code) {
        const error = new Error(telephony.failMessage ?? `Twilio ${code}`) as Error & { code: number };
        error.code = code;
        throw error;
      }
      return { sid: `CA${String(requests.length).padStart(4, "0")}` };
    },
    async startRecording(callSid: string, request: StartRecordingRequest) {
      ops.push("startRecording");
      recordingStarts.push({ callSid, request });
      const failure = recordingFailures.shift();
      if (failure) throw new Error(failure);
      return { sid: `RE${String(recordingStarts.length).padStart(32, "0")}` };
    },
    async hangup(sid: string) {
      ops.push("hangup");
      hangups.push(sid);
    },
    async updateTwiml(sid: string, twiml: string) {
      ops.push("updateTwiml");
      updates.push({ sid, twiml });
      if (telephony.updateError) throw new Error(telephony.updateError);
    },
    async findCallerId(phone: string) {
      ops.push("findCallerId");
      lookups.push(phone);
      const failure = telephony.lookupError;
      if (failure) {
        telephony.lookupError = null;
        throw new Error(failure);
      }
      return telephony.callerIds.get(phone) ?? null;
    },
  };
  return telephony;
}

export function harness(options?: {
  env?: AppEnv;
  now?: Date;
  agent?: AgentConfig;
  telephony?: FakeTelephony;
  nationalDnc?: NationalDncScrubber;
  loadRecording?: (recordingSid: string) => Promise<RecordingMedia>;
  log?: Logger;
  onDialed?: (call: CallRecord) => void;
}) {
  const env = options?.env ?? testEnv();
  const agent = options?.agent ?? applyRuntimeVoice(applyAmdOverrides(loadAgentConfig("config/agent.json"), env), env);
  const store = new Store(":memory:");
  const telephony = options?.telephony ?? fakeTelephony();
  const nationalDnc =
    options?.nationalDnc ??
    createNationalDncScrubber({
      mode: env.NATIONAL_DNC_MODE,
      webhookUrl: env.NATIONAL_DNC_WEBHOOK_URL,
      webhookToken: env.NATIONAL_DNC_WEBHOOK_TOKEN,
    });
  const calls = new CallService({
    store,
    env,
    agent,
    telephony,
    nationalDnc,
    now: () => options?.now ?? new Date("2026-10-19T15:00:00.000Z"),
    log: options?.log ?? quietLog(),
    onDialed: options?.onDialed,
  });
  const app = createApp({ env, store, calls, loadRecording: options?.loadRecording });
  return { env, agent, store, telephony, calls, app, nationalDnc, log: options?.log ?? quietLog() };
}

export async function listen(app: ReturnType<typeof createApp>): Promise<{
  base: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

export interface HttpResult {
  status: number;
  headers: { get(name: string): string | null; getSetCookie(): string[] };
  text(): Promise<string>;
  json(): Promise<unknown>;
}

/** Node fetch cannot set Host. Portal tests send it through this client. */
export function httpFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<HttpResult> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: init.method ?? "GET",
        headers: init.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const setCookie = res.headers["set-cookie"] ?? [];
          const list = Array.isArray(setCookie) ? setCookie : [setCookie];
          resolve({
            status: res.statusCode ?? 0,
            headers: {
              get(name: string) {
                const value = res.headers[name.toLowerCase()];
                if (Array.isArray(value)) return value.join(", ");
                return value ?? null;
              },
              getSetCookie: () => list,
            },
            async text() {
              return raw;
            },
            async json() {
              return JSON.parse(raw) as unknown;
            },
          });
        });
      },
    );
    req.on("error", reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

export const consentedLead = {
  name: "Jane Doe",
  phone: "+17135551212",
  timezone: "America/Chicago",
  notes: "Web form, home and auto, ZIP 77002",
  consent: {
    granted: true,
    timestamp: "2026-10-18T15:04:00.000Z",
    source: "website quote form",
    text: "I agree to calls from Acme Corp, including an AI assistant, about my quote request.",
  },
};
