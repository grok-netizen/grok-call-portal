import express, { type NextFunction, type Request, type Response } from "express";
import type { AppEnv } from "../config.js";
import type { Store } from "../db.js";
import { bearerOk, tokensMatch } from "./auth.js";
import { fetchTwilioRecording, type RecordingMedia } from "../calls/recording.js";
import { twilioSignatureValid } from "./signature.js";
import { adminPage } from "../admin/page.js";
import { detailCall, type CallService } from "../calls/service.js";
import { parseOutcomeSummary } from "../calls/personal.js";
import { isCallOutcome } from "../calls/state.js";
import { parseE164 } from "../compliance/phone.js";
import { mountMcp } from "../mcp/http.js";
import { createRateLimit } from "../portal/auth.js";
import { mountPortal, type PortalRuntime } from "../portal/routes.js";

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}

export function createApp(deps: {
  env: AppEnv;
  store: Store;
  calls: CallService;
  loadRecording?: (recordingSid: string) => Promise<RecordingMedia>;
  portal?: PortalRuntime | null;
}): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "microphone=(self), camera=(), geolocation=()");
    if (deps.env.NODE_ENV === "production") {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
  });
  app.use(express.json({ limit: "64kb" }));
  app.use(express.urlencoded({ extended: false }));

  const apiRateLimit = createRateLimit(120, 60_000);
  const requireApiRateLimit = (req: Request, res: Response, next: NextFunction) => {
    const ip = (req.ip || req.socket.remoteAddress || "unknown").slice(0, 80);
    if (apiRateLimit.blocked(ip)) {
      res.status(429).json({ error: "Too many requests. Try again shortly.", code: "RATE_LIMITED" });
      return;
    }
    apiRateLimit.hit(ip);
    next();
  };

  app.get("/health", (_req, res) => {
    try {
      deps.store.ping();
      res.json({
        ok: true,
        service: "grok-call-portal",
        time: new Date().toISOString(),
      });
    } catch {
      res.status(500).json({ ok: false, service: "grok-call-portal" });
    }
  });

  app.get("/admin", (_req, res) => {
    res.type("html").send(adminPage(deps.env.PORTAL_TITLE));
  });

  const requireAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!bearerOk(req.header("authorization"), deps.env.API_AUTH_TOKEN)) {
      res.status(401).json({ error: "Missing or invalid bearer token.", code: "UNAUTHORIZED" });
      return;
    }
    next();
  };

  const requireTwilio = (req: Request, res: Response, next: NextFunction) => {
    if (!deps.env.TWILIO_VALIDATE_SIGNATURES) {
      next();
      return;
    }
    const url = `${deps.env.PUBLIC_BASE_URL}${req.originalUrl}`;
    const ok = twilioSignatureValid({
      authToken: deps.env.TWILIO_AUTH_TOKEN,
      signature: req.header("x-twilio-signature"),
      url,
      params: (req.body ?? {}) as Record<string, unknown>,
    });
    if (!ok) {
      res.status(403).type("text/plain").send("Invalid Twilio signature");
      return;
    }
    next();
  };

  app.post(
    "/personal-calls",
    requireApiRateLimit,
    requireAuth,
    asyncRoute(async (req, res) => {
      const idempotency = req.header("idempotency-key");
      const result = await deps.calls.placePersonal(
        {
          to: req.body?.to,
          recipient: req.body?.recipient,
          on_behalf_of: req.body?.on_behalf_of,
          goal: req.body?.goal,
          authority: req.body?.authority,
          voice: req.body?.voice,
          voicemail: req.body?.voicemail,
          voicemail_behavior: req.body?.voicemail_behavior,
          voicemail_message: req.body?.voicemail_message,
          max_duration_seconds: req.body?.max_duration_seconds,
          notes: req.body?.notes,
          context: req.body?.context,
          language: req.body?.language,
          timezone: req.body?.timezone,
          greeting: req.body?.greeting,
          allow_transfer: req.body?.allow_transfer,
          screener_message: req.body?.screener_message,
          sales_override: req.body?.sales_override,
          sales_override_reason: req.body?.sales_override_reason,
          call_mode: req.body?.call_mode,
          ambience: req.body?.ambience,
          from_number: req.body?.from_number,
        },
        idempotency?.trim() || null,
      );
      res.status(result.httpStatus).json(result.body);
    }),
  );

  app.get("/calls", requireApiRateLimit, requireAuth, (req, res) => {
    const limitRaw = Number(req.query.limit ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 50;
    const outcome = typeof req.query.outcome === "string" ? req.query.outcome : undefined;
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const type = typeof req.query.type === "string" ? req.query.type : undefined;
    if (type && type !== "personal") {
      res.status(400).json({ error: "Type filter must be personal.", code: "BAD_REQUEST" });
      return;
    }
    if (outcome && !isCallOutcome(outcome)) {
      res.status(400).json({ error: "Unknown outcome filter.", code: "BAD_REQUEST" });
      return;
    }
    const calls = deps.store.listCalls({ limit, outcome, status, type }).map((call) => ({
      id: call.id,
      type: call.callType,
      leadName: call.leadName,
      phone: call.phone,
      status: call.status,
      outcome: call.outcome,
      goal: call.goal,
      outcomeSummary: parseOutcomeSummary(call.outcomeSummary),
      fromNumber: call.fromNumber,
      callerIdSource: call.callerIdSource,
      durationSeconds: call.durationSeconds,
      hangupReason: call.hangupReason,
      callbackTime: call.callbackTime,
      productInterest: call.productInterest,
      answeredBy: call.answeredBy,
      refusalCode: call.refusalCode,
      error: call.error,
      transferStatus: call.transferStatus,
      transferTo: call.transferTo,
      transferDetail: call.transferDetail,
      salesOverride: deps.calls.publicBody(call).salesOverride,
      createdAt: call.createdAt,
    }));
    res.json({ calls });
  });

  app.get("/calls/:id", requireApiRateLimit, requireAuth, (req, res) => {
    const call = deps.store.getCall(req.params.id);
    if (!call) {
      res.status(404).json({ error: "No call with that id.", code: "NOT_FOUND" });
      return;
    }
    res.json(detailCall(call, deps.store));
  });

  app.get("/dnc", requireApiRateLimit, requireAuth, (_req, res) => {
    res.json({ numbers: deps.store.dncList() });
  });

  app.post("/dnc", requireApiRateLimit, requireAuth, (req, res) => {
    const parsed = typeof req.body?.phone === "string" ? parseE164(req.body.phone) : null;
    if (!parsed || !parsed.ok) {
      res.status(400).json({
        error: parsed && !parsed.ok ? parsed.message : "Phone is required.",
        code: "BAD_REQUEST",
      });
      return;
    }
    const reason = typeof req.body?.reason === "string" && req.body.reason.trim() ? req.body.reason.trim() : "manual";
    deps.store.dncAdd({
      phone: parsed.phone,
      reason: reason.slice(0, 300),
      source: "manual",
      callId: null,
      createdAt: new Date().toISOString(),
    });
    res.status(201).json({ phone: parsed.phone, status: "listed" });
  });

  app.delete("/dnc/:phone", requireApiRateLimit, requireAuth, (req, res) => {
    if (req.body?.confirm !== "remove") {
      res.status(400).json({
        error: 'Send {"confirm":"remove"} to delete a do-not-call entry.',
        code: "BAD_REQUEST",
      });
      return;
    }
    const parsed = parseE164(req.params.phone);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.message, code: "BAD_REQUEST" });
      return;
    }
    const removed = deps.store.dncRemove(parsed.phone);
    res.json({ phone: parsed.phone, removed });
  });

  app.post("/twilio/voice", requireTwilio, (req, res) => {
    const xml = deps.calls.voiceTwiml({
      callId: typeof req.query.callId === "string" ? req.query.callId : undefined,
      callSid: typeof req.body?.CallSid === "string" ? req.body.CallSid : undefined,
      answeredBy: typeof req.body?.AnsweredBy === "string" ? req.body.AnsweredBy : undefined,
    });
    res.type("text/xml").send(xml);
  });

  app.post("/twilio/transfer-whisper", requireTwilio, (req, res) => {
    const callId = typeof req.query.callId === "string" ? req.query.callId : "";
    res.type("text/xml").send(deps.calls.transferWhisperTwiml(callId));
  });

  app.post("/twilio/transfer-result", requireTwilio, (req, res) => {
    const callId = typeof req.query.callId === "string" ? req.query.callId : "";
    const body = (req.body ?? {}) as Record<string, unknown>;
    const xml = deps.calls.applyDialResult(callId, {
      dialCallStatus: typeof body.DialCallStatus === "string" ? body.DialCallStatus : undefined,
      dialBridged: typeof body.DialBridged === "string" ? body.DialBridged : undefined,
      dialCallDuration: typeof body.DialCallDuration === "string" ? body.DialCallDuration : undefined,
    });
    res.type("text/xml").send(xml);
  });

  app.post("/twilio/amd", requireTwilio, (req, res) => {
    deps.calls.amdStatus({
      callSid: typeof req.body?.CallSid === "string" ? req.body.CallSid : undefined,
      answeredBy: typeof req.body?.AnsweredBy === "string" ? req.body.AnsweredBy : undefined,
    });
    res.type("text/xml").send("<Response/>");
  });

  app.post("/twilio/recording", requireTwilio, (req, res) => {
    deps.calls.recordingUpdate({
      callSid: typeof req.body?.CallSid === "string" ? req.body.CallSid : undefined,
      recordingSid: typeof req.body?.RecordingSid === "string" ? req.body.RecordingSid : undefined,
      recordingStatus: typeof req.body?.RecordingStatus === "string" ? req.body.RecordingStatus : undefined,
      recordingDuration: typeof req.body?.RecordingDuration === "string" ? req.body.RecordingDuration : undefined,
      recordingChannels: typeof req.body?.RecordingChannels === "string" ? req.body.RecordingChannels : undefined,
    });
    res.type("text/xml").send("<Response/>");
  });

  app.get(
    "/recordings/:filename",
    requireAuth,
    asyncRoute(async (req, res) => {
      const filename = req.params.filename;
      if (!filename.endsWith(".mp3")) {
        res.status(404).json({ error: "No recording with that id.", code: "NOT_FOUND" });
        return;
      }
      const call = deps.store.getCall(filename.slice(0, -4));
      if (!call?.recordingSid || call.recordingStatus !== "completed") {
        res.status(404).json({ error: "Recording is not ready.", code: "NOT_FOUND" });
        return;
      }
      const access = typeof req.query.access === "string" ? req.query.access : "";
      const expires = Date.parse(call.recordingAccessExpiresAt ?? "");
      const tokenOk =
        Boolean(call.recordingAccessToken) &&
        Boolean(access) &&
        tokensMatch(access, call.recordingAccessToken ?? "");
      if (!tokenOk) {
        res.status(403).json({ error: "Recording link is missing or invalid.", code: "FORBIDDEN" });
        return;
      }
      if (!Number.isFinite(expires) || expires <= Date.now()) {
        res.status(403).json({ error: "Recording link has expired.", code: "FORBIDDEN" });
        return;
      }
      const loaded = deps.loadRecording
        ? await deps.loadRecording(call.recordingSid).then(
            (media) => ({ ok: true as const, media }),
            () => ({ ok: false as const, status: 502 }),
          )
        : await fetchTwilioRecording({
            accountSid: deps.env.TWILIO_ACCOUNT_SID,
            authToken: deps.env.TWILIO_AUTH_TOKEN,
            recordingSid: call.recordingSid,
          });
      if (!loaded.ok) {
        res.status(502).json({ error: "Recording media is unavailable.", code: "RECORDING_UNAVAILABLE" });
        return;
      }
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Disposition", `inline; filename="${call.id}.mp3"`);
      res.send(Buffer.from(loaded.media.bytes));
    }),
  );

  app.post("/twilio/status", requireTwilio, (req, res) => {
    deps.calls.statusUpdate({
      callSid: typeof req.body?.CallSid === "string" ? req.body.CallSid : undefined,
      callStatus: typeof req.body?.CallStatus === "string" ? req.body.CallStatus : undefined,
      callDuration: typeof req.body?.CallDuration === "string" ? req.body.CallDuration : undefined,
      answeredBy: typeof req.body?.AnsweredBy === "string" ? req.body.AnsweredBy : undefined,
    });
    res.type("text/xml").send("<Response/>");
  });

  if (deps.portal) mountPortal(app, deps.portal);
  mountMcp(app, {
    calls: deps.calls,
    store: deps.store,
    token: deps.env.API_AUTH_TOKEN,
    casual: deps.env.PERSONAL_CASUAL_ENABLED,
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = error instanceof Error ? error.message : "Unexpected error";
    res.status(500).json({ error: message, code: "INTERNAL" });
  });

  return app;
}
