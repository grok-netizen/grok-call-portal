import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { NextFunction, Request, Response } from "express";
import type { Express } from "express";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { WebSocketServer, type WebSocket } from "ws";
import type { AppEnv } from "../config.js";
import type { Store } from "../db.js";
import type { Logger } from "../logger.js";
import { PORTAL_WORKLET_JS } from "./audio.js";
import { PORTAL_APP_JS } from "./browser-script.js";
import {
  createRateLimit,
  createSessionStore,
  csrfMatch,
  secretMatch,
  type RateLimit,
  type SessionStore,
} from "./auth.js";
import { PortalHub, readListenStats, type PortalLine } from "./bridge.js";
import { HEARTBEAT_MS, watchHeartbeat } from "./heartbeat.js";
import { TakeoverBoard } from "./takeover.js";
import { portalPage } from "./page.js";
import type { SoundboardBoard } from "../soundboard/board.js";
import type { ClipLibrary } from "../soundboard/clips.js";
import { soundboardPanel, soundboardScript } from "../soundboard/panel.js";
import { createPortalSoundboard, mountSoundboardPreview, soundboardSocketMessage } from "../soundboard/portal.js";
import {
  PORTAL_DISPLAY_NAME,
  PORTAL_RP_NAME,
  PORTAL_USER_ID,
  PORTAL_USER_NAME,
  asAuthentication,
  asRegistration,
  challengeFromClientData,
  clientDataFromBody,
  createChallengeStore,
  parseTransports,
  relyingParty,
  type ChallengeStore,
} from "./webauthn.js";

const FAILURES = 8;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const OPTION_ATTEMPTS = 30;
const OPTION_GLOBAL_MAX = 60;
const OPTION_GLOBAL_WINDOW_MS = 60 * 1000;
const MAX_SOCKETS_PER_SESSION = 8;
const LIVE_STATUSES = new Set(["dialing", "ringing", "in_progress", "voicemail"]);
const PORTAL_SESSION = Symbol("portalSession");
const PORTAL_FONTS = ["oswald.woff2", "source-sans-3.woff2"];

export interface PortalCrypto {
  generateRegistrationOptions: typeof generateRegistrationOptions;
  verifyRegistrationResponse: typeof verifyRegistrationResponse;
  generateAuthenticationOptions: typeof generateAuthenticationOptions;
  verifyAuthenticationResponse: typeof verifyAuthenticationResponse;
}

export interface PortalRuntime {
  env: AppEnv;
  store: Store;
  log: Logger;
  hub: PortalHub;
  sessions: SessionStore;
  challenges: ChallengeStore;
  failures: RateLimit;
  options: RateLimit;
  optionsGlobal: RateLimit;
  crypto: PortalCrypto;
  sockets: Map<string, Set<WebSocket>>;
  board: TakeoverBoard;
  /** The portal's Hang up. The call records "portal_hangup", so its hangupReason is "portal". 409 when the call already ended. */
  hangup: (callId: string, reason: "portal_hangup") => { httpStatus: number };
  /** Null unless PORTAL_SOUNDBOARD_ENABLED is on. */
  soundboard: SoundboardBoard | null;
}

export function createPortalRuntime(input: {
  env: AppEnv;
  store: Store;
  log: Logger;
  crypto?: PortalCrypto;
  now?: () => number;
  hangup?: (callId: string, reason: "portal_hangup") => { httpStatus: number };
  /** Tests: the soundboard's clips, instead of the ones in assets/soundboard. */
  soundboardLibrary?: ClipLibrary;
}): PortalRuntime {
  const now = input.now ?? Date.now;
  const runtime: PortalRuntime = {
    env: input.env,
    store: input.store,
    log: input.log,
    sessions: createSessionStore(input.env.PORTAL_SESSION_SECRET, now),
    challenges: createChallengeStore(now),
    failures: createRateLimit(FAILURES, FAILURE_WINDOW_MS, now),
    options: createRateLimit(OPTION_ATTEMPTS, FAILURE_WINDOW_MS, now),
    optionsGlobal: createRateLimit(OPTION_GLOBAL_MAX, OPTION_GLOBAL_WINDOW_MS, now),
    crypto: input.crypto ?? {
      generateRegistrationOptions,
      verifyRegistrationResponse,
      generateAuthenticationOptions,
      verifyAuthenticationResponse,
    },
    sockets: new Map(),
    hub: null as unknown as PortalHub,
    board: null as unknown as TakeoverBoard,
    hangup: input.hangup ?? (() => ({ httpStatus: 503 })),
    soundboard: null,
  };
  runtime.hub = new PortalHub({
    onListen: (callId, listenerId) => input.store.addEvent(callId, "portal_listen_start", `listener=${listenerId}`),
    onStop: (callId, listenerId) => input.store.addEvent(callId, "portal_listen_stop", `listener=${listenerId}`),
    onAudioDropped: (callId, listenerId, frames) =>
      input.store.addEvent(callId, "portal_audio_dropped", `listener=${listenerId} frames=${frames}`),
    onListenStats: (callId, listenerId, stats) =>
      input.store.addEvent(
        callId,
        "portal_listen_stats",
        `listener=${listenerId} trimmedMs=${stats.trimmedMs} clears=${stats.clears}`,
      ),
  });
  runtime.board = new TakeoverBoard({
    onStart: (callId, listenerId) => {
      input.store.addEvent(callId, "takeover_start", `listener=${listenerId}`);
      markOwner(runtime, callId, `${ownerLabel(runtime)} took over.`);
    },
    onHandback: (callId, listenerId, reason, startedAt) => {
      if (reason === "transfer" || reason === "ended") {
        input.store.addEvent(callId, "takeover_end", `listener=${listenerId} reason=${reason}`);
      } else {
        const detail = reason === "reconnect" ? `listener=${listenerId} reason=reconnect` : `listener=${listenerId}`;
        input.store.addEvent(callId, "handback", detail);
        markOwner(runtime, callId, `${ownerLabel(runtime)} handed the call back.`);
      }
      markOwner(runtime, callId, spokeLine(startedAt, Date.now(), ownerLabel(runtime)));
    },
    onOwnerAudio: (callId, payload, exceptListenerId) => {
      runtime.hub.pushAudio(callId, 1, payload, { except: exceptListenerId });
    },
    transferActive: (callId) => {
      const call = input.store.getCall(callId);
      return call?.transferStatus === "dialing" || call?.transferStatus === "answered";
    },
    notify: (callId, message) => runtime.hub.pushJson(callId, message),
  });
  runtime.soundboard = createPortalSoundboard({
    env: input.env,
    store: input.store,
    log: input.log,
    hub: () => runtime.hub,
    library: input.soundboardLibrary,
  });
  const sweep = setInterval(() => {
    runtime.challenges.sweep();
    runtime.failures.sweep();
    runtime.options.sweep();
    runtime.optionsGlobal.sweep();
    runtime.sessions.sweep();
  }, 60_000);
  sweep.unref();
  return runtime;
}

/** How the portal names the owner in transcript lines: OWNER_NAME when set, otherwise "The owner". */
function ownerLabel(runtime: PortalRuntime): string {
  return runtime.env.OWNER_NAME?.trim() || "The owner";
}

function markOwner(runtime: PortalRuntime, callId: string, text: string): void {
  const createdAt = new Date().toISOString();
  runtime.store.addTranscript({ callId, speaker: "owner", text, itemId: null, createdAt });
  runtime.hub.pushLine(callId, { itemId: null, speaker: "owner", text, createdAt });
}

function spokeLine(startedAt: number, endedAt: number, owner: string): string {
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
  return `${owner} spoke directly from ${clock.format(startedAt)} to ${clock.format(endedAt)} CT.`;
}

export function headerHostname(host: string | undefined): string {
  const value = (host ?? "").trim().toLowerCase();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end > 1 ? value.slice(1, end) : "";
  }
  return value.split(":")[0] ?? "";
}

function clientIp(req: Request): string {
  return (req.ip || req.socket.remoteAddress || "unknown").slice(0, 80);
}

function cookieSecure(runtime: PortalRuntime): boolean {
  return runtime.env.PORTAL_ORIGIN.startsWith("https://");
}

function portalHostOk(runtime: PortalRuntime, host: string | undefined): boolean {
  return headerHostname(host) === new URL(runtime.env.PORTAL_ORIGIN).hostname;
}

function originOk(runtime: PortalRuntime, origin: string | undefined): boolean {
  return origin === runtime.env.PORTAL_ORIGIN;
}

function sendError(res: Response, status: number, error: string): void {
  res.status(status).json({ error });
}

export function portalCalls(store: Store, liveIds: string[], now = Date.now()) {
  const byId = new Map<string, ReturnType<Store["getCall"]>>();
  for (const status of ["dialing", "ringing", "in_progress"]) {
    for (const call of store.listCalls({ limit: 50, status })) byId.set(call.id, call);
  }
  for (const id of liveIds) {
    const call = store.getCall(id);
    if (call && LIVE_STATUSES.has(call.status)) byId.set(call.id, call);
  }
  return [...byId.values()]
    .filter((call): call is NonNullable<typeof call> => Boolean(call))
    .map((call) => {
      const from = Date.parse(call.answeredAt ?? call.startedAt ?? call.createdAt);
      const elapsedSeconds = Number.isFinite(from) ? Math.max(0, Math.round((now - from) / 1000)) : 0;
      return {
        id: call.id,
        recipient: call.recipient || call.leadName,
        phone: call.phone,
        type: call.callType,
        voice: call.voice,
        status: call.status,
        elapsedSeconds,
      };
    });
}

// The request name is only ever a key into this map, never part of a path.
function loadPortalFonts(log: Logger): Map<string, Buffer> {
  const fonts = new Map<string, Buffer>();
  for (const name of PORTAL_FONTS) {
    try {
      fonts.set(name, readFileSync(new URL(`../../public/portal/fonts/${name}`, import.meta.url)));
    } catch {
      log.warn("portal font missing", { name });
    }
  }
  return fonts;
}

export function mountPortal(app: Express, runtime: PortalRuntime): void {
  app.set("trust proxy", 1);
  const party = relyingParty(runtime.env.PORTAL_ORIGIN, runtime.env.PORTAL_RP_ID);
  const fonts = loadPortalFonts(runtime.log);
  const soundboard = runtime.soundboard;
  const appJs = soundboard ? PORTAL_APP_JS + soundboardScript(soundboard.library) : PORTAL_APP_JS;
  const page = portalPage(soundboard ? soundboardPanel(soundboard.library) : null, runtime.env.PORTAL_TITLE);

  app.use((req, res, next) => {
    if (!req.path.startsWith("/portal")) {
      next();
      return;
    }
    if (!portalHostOk(runtime, req.header("host"))) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    next();
  });

  const requireSession = (req: Request, res: Response, next: NextFunction) => {
    if (!runtime.sessions.read(req.header("cookie"))) {
      sendError(res, 401, "Sign in with your passkey.");
      return;
    }
    next();
  };

  app.get("/portal/app.js", (_req, res) => {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(appJs);
  });

  if (soundboard) mountSoundboardPreview(app, soundboard, requireSession);

  app.get("/portal/fonts/:name", (req, res) => {
    const font = fonts.get(req.params.name);
    if (!font) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    res.setHeader("Content-Type", "font/woff2");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(font);
  });

  app.get("/portal/worklet.js", (_req, res) => {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(PORTAL_WORKLET_JS);
  });

  app.get("/portal", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; worker-src 'self'; connect-src 'self'; img-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'self'",
    );
    res.type("html").send(page);
  });

  app.get("/portal/session", (req, res) => {
    const session = runtime.sessions.read(req.header("cookie"));
    if (!session) {
      sendError(res, 401, "Sign in with your passkey.");
      return;
    }
    res.json({ ok: true, csrf: session.csrf });
  });

  app.get("/portal/calls", requireSession, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ calls: portalCalls(runtime.store, runtime.hub.liveIds()) });
  });

  app.post("/portal/logout", (req, res) => {
    if (!originOk(runtime, req.header("origin"))) {
      sendError(res, 403, "That action was not authorized.");
      return;
    }
    const session = runtime.sessions.read(req.header("cookie"));
    if (session) {
      const held = runtime.sockets.get(session.id);
      if (held) {
        for (const socket of [...held]) socket.close(4401, "logged out");
      }
    }
    runtime.sessions.revoke(req.header("cookie"));
    res.setHeader("Set-Cookie", runtime.sessions.clearCookie(cookieSecure(runtime)));
    res.json({ ok: true });
  });

  const registrationAllowed = (req: Request): boolean => {
    if (!runtime.env.PORTAL_REGISTRATION_OPEN) return false;
    return originOk(runtime, req.header("origin"));
  };

  app.post("/portal/register/options", async (req, res) => {
    if (!registrationAllowed(req)) {
      sendError(res, 403, "Registration is closed.");
      return;
    }
    const ip = clientIp(req);
    if (runtime.optionsGlobal.blocked("all") || runtime.failures.blocked(ip) || runtime.options.blocked(ip)) {
      sendError(res, 429, "Too many attempts. Wait and try again.");
      return;
    }
    runtime.optionsGlobal.hit("all");
    runtime.options.hit(ip);
    const token = req.header("x-portal-setup-token") ?? "";
    if (!secretMatch(token, runtime.env.PORTAL_SETUP_TOKEN)) {
      runtime.failures.hit(ip);
      sendError(res, runtime.failures.blocked(ip) ? 429 : 401, "Setup token was not accepted.");
      return;
    }
    const existing = runtime.store.listPortalCredentials();
    const options = await runtime.crypto.generateRegistrationOptions({
      rpName: runtime.env.PORTAL_RP_NAME || PORTAL_RP_NAME,
      rpID: party.rpID,
      userName: PORTAL_USER_NAME,
      userID: PORTAL_USER_ID,
      userDisplayName: runtime.env.OWNER_NAME || PORTAL_DISPLAY_NAME,
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: existing.map((row) => ({ id: row.id, transports: parseTransports(row.transports) })),
    });
    runtime.challenges.put("register", options.challenge);
    res.json(options);
  });

  app.post("/portal/register/verify", async (req, res) => {
    if (!registrationAllowed(req)) {
      sendError(res, 403, "Registration is closed.");
      return;
    }
    const ip = clientIp(req);
    if (runtime.failures.blocked(ip)) {
      sendError(res, 429, "Too many attempts. Wait and try again.");
      return;
    }
    const token = req.header("x-portal-setup-token") ?? "";
    if (!secretMatch(token, runtime.env.PORTAL_SETUP_TOKEN)) {
      runtime.failures.hit(ip);
      sendError(res, runtime.failures.blocked(ip) ? 429 : 401, "Setup token was not accepted.");
      return;
    }
    const body = asRegistration(req.body);
    const clientData = body ? clientDataFromBody(body) : null;
    const challenge = clientData ? challengeFromClientData(clientData) : null;
    if (!body || !challenge || !runtime.challenges.take("register", challenge)) {
      sendError(res, 400, "This ceremony expired. Start again.");
      return;
    }
    try {
      const verified = await runtime.crypto.verifyRegistrationResponse({
        response: body,
        expectedChallenge: challenge,
        expectedOrigin: party.origin,
        expectedRPID: party.rpID,
        requireUserVerification: true,
      });
      if (!verified.verified) {
        runtime.failures.hit(ip);
        sendError(res, 401, "Passkey was not accepted.");
        return;
      }
      const credential = verified.registrationInfo.credential;
      const transports = body.response.transports?.length ? JSON.stringify(body.response.transports) : null;
      try {
        runtime.store.savePortalCredential({
          id: credential.id,
          publicKey: credential.publicKey,
          counter: credential.counter,
          transports,
          createdAt: new Date().toISOString(),
        });
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
        if (code.startsWith("SQLITE_CONSTRAINT")) {
          sendError(res, 409, "That passkey is already registered.");
          return;
        }
        throw error;
      }
      runtime.store.addPortalEvent("portal_credential_added", credential.id.slice(0, 8));
      res.json({ ok: true });
    } catch {
      runtime.failures.hit(ip);
      runtime.log.warn("portal passkey rejected", { route: "register" });
      sendError(res, 401, "Passkey was not accepted.");
    }
  });

  app.post("/portal/login/options", async (req, res) => {
    const ip = clientIp(req);
    if (runtime.optionsGlobal.blocked("all") || runtime.failures.blocked(ip) || runtime.options.blocked(ip)) {
      sendError(res, 429, "Too many attempts. Wait and try again.");
      return;
    }
    runtime.optionsGlobal.hit("all");
    runtime.options.hit(ip);
    const credentials = runtime.store.listPortalCredentials();
    if (credentials.length === 0) {
      sendError(res, 400, "No passkey is registered yet.");
      return;
    }
    const options = await runtime.crypto.generateAuthenticationOptions({
      rpID: party.rpID,
      userVerification: "required",
      allowCredentials: [],
    });
    runtime.challenges.put("login", options.challenge);
    res.json(options);
  });

  app.post("/portal/login/verify", async (req, res) => {
    const ip = clientIp(req);
    if (runtime.failures.blocked(ip)) {
      sendError(res, 429, "Too many attempts. Wait and try again.");
      return;
    }
    const body = asAuthentication(req.body);
    const clientData = body ? clientDataFromBody(body) : null;
    const challenge = clientData ? challengeFromClientData(clientData) : null;
    if (!body || !challenge || !runtime.challenges.take("login", challenge)) {
      sendError(res, 400, "This ceremony expired. Start again.");
      return;
    }
    const stored = runtime.store.getPortalCredential(body.id);
    if (!stored) {
      runtime.failures.hit(ip);
      sendError(res, 401, "Passkey was not accepted.");
      return;
    }
    try {
      const verified = await runtime.crypto.verifyAuthenticationResponse({
        response: body,
        expectedChallenge: challenge,
        expectedOrigin: party.origin,
        expectedRPID: party.rpID,
        requireUserVerification: true,
        credential: {
          id: stored.id,
          publicKey: Uint8Array.from(stored.publicKey),
          counter: stored.counter,
          transports: parseTransports(stored.transports),
        },
      });
      if (!verified.verified) {
        runtime.failures.hit(ip);
        sendError(res, 401, "Passkey was not accepted.");
        return;
      }
      runtime.store.updatePortalCounter(stored.id, verified.authenticationInfo.newCounter);
      const issued = runtime.sessions.issue(cookieSecure(runtime));
      res.setHeader("Set-Cookie", issued.cookie);
      res.json({ ok: true });
    } catch {
      runtime.failures.hit(ip);
      runtime.log.warn("portal passkey rejected", { route: "login" });
      sendError(res, 401, "Passkey was not accepted.");
    }
  });
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  const body = reason;
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
  socket.destroy();
}

export function attachPortalSocket(runtime: PortalRuntime, options: { heartbeatMs?: number } = {}): {
  wss: WebSocketServer;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
} {
  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (socket: WebSocket, request: IncomingMessage) => {
    const session = (request as IncomingMessage & { [PORTAL_SESSION]?: { id: string; csrf: string } })[PORTAL_SESSION];
    if (!session) {
      socket.close(4401, "unauthorized");
      return;
    }
    let open = runtime.sockets.get(session.id);
    if (open && open.size >= MAX_SOCKETS_PER_SESSION) {
      socket.close(4429, "too many");
      return;
    }
    if (!open) {
      open = new Set();
      runtime.sockets.set(session.id, open);
    }
    open.add(socket);
    const listenerId = randomBytes(16).toString("hex");
    // BOB_SMOOTH_ENABLED: a socket that stops answering pings is ended, so a dead page cannot keep a takeover's hold.
    const heartbeat = watchHeartbeat(socket, undefined, options.heartbeatMs ?? HEARTBEAT_MS);
    let closed = false;
    const release = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      heartbeat?.cancel();
      try {
        runtime.board.listenerGone(listenerId);
        runtime.hub.removeListener(listenerId);
      } catch {
        // Shutdown can close the database before this socket.
      }
      const held = runtime.sockets.get(session.id);
      held?.delete(socket);
      if (held && held.size === 0) runtime.sockets.delete(session.id);
    };
    const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
    const authorize = (csrf: unknown): boolean =>
      originOk(runtime, origin) && typeof csrf === "string" && csrfMatch(csrf, session.csrf);
    runtime.hub.addListener(listenerId, {
      sendJson: (message) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
      },
      sendAudio: (frame) => {
        if (socket.readyState === socket.OPEN) socket.send(frame);
      },
      get bufferedAmount() {
        return socket.bufferedAmount;
      },
    });
    const sendCalls = () => {
      if (socket.readyState !== socket.OPEN) return;
      try {
        socket.send(JSON.stringify({ type: "calls", calls: portalCalls(runtime.store, runtime.hub.liveIds()) }));
      } catch {
        // A closed store or socket during shutdown is not a call failure.
      }
    };
    sendCalls();
    const timer = setInterval(sendCalls, 2000);
    timer.unref?.();
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (bytes.length === 0 || bytes.length > 1600 || bytes.length % 160 !== 0) return;
        runtime.board.ownerAudio(listenerId, bytes.toString("base64"));
        return;
      }
      const text = typeof data === "string" ? data : data.toString();
      let message: { type?: string; callId?: string; csrf?: unknown; trimmedMs?: unknown; clears?: unknown };
      try {
        message = JSON.parse(text) as typeof message;
      } catch {
        return;
      }
      if (message.type === "unlisten") {
        runtime.hub.unlisten(listenerId);
        return;
      }
      if (message.type === "listen_stats") {
        const stats = readListenStats(message);
        if (stats && typeof message.callId === "string") runtime.hub.noteListenStats(listenerId, message.callId, stats);
        return;
      }
      if (
        runtime.soundboard &&
        soundboardSocketMessage({
          board: runtime.soundboard,
          message,
          listenerId,
          owner: session.id,
          authorize,
          callLive: (callId) => LIVE_STATUSES.has(runtime.store.getCall(callId)?.status ?? ""),
          listening: (id, callId) => runtime.hub.isListening(id, callId),
          send: (reply) => socket.send(JSON.stringify(reply)),
        })
      ) {
        return;
      }
      if (message.type === "takeover" || message.type === "handback" || message.type === "hangup") {
        if (!authorize(message.csrf)) {
          socket.send(JSON.stringify({ type: "error", message: "That action was not authorized." }));
          return;
        }
        if (typeof message.callId !== "string" || !message.callId) return;
        const call = runtime.store.getCall(message.callId);
        // A hang-up goes to the call service, which knows whether the call is still up whatever its status says.
        if (!call || (message.type !== "hangup" && !LIVE_STATUSES.has(call.status))) {
          socket.send(JSON.stringify({ type: "error", message: "That call is not live." }));
          return;
        }
        if (message.type === "takeover" && !runtime.hub.isListening(listenerId, call.id)) {
          socket.send(JSON.stringify({ type: "error", message: "Listen to the call before you take over." }));
          return;
        }
        if (message.type === "hangup") {
          const result = runtime.hangup(call.id, "portal_hangup");
          if (result.httpStatus === 409) {
            socket.send(JSON.stringify({ type: "error", message: "That call already ended." }));
            return;
          }
          if (result.httpStatus >= 400) {
            socket.send(JSON.stringify({ type: "error", message: "The call could not be hung up." }));
            return;
          }
          runtime.board.dropHold(call.id);
          runtime.store.addEvent(call.id, "portal_hangup", `listener=${listenerId}`);
          markOwner(runtime, call.id, `${ownerLabel(runtime)} hung up.`);
          socket.send(JSON.stringify({ type: "hungup", callId: call.id }));
          return;
        }
        const outcome =
          message.type === "takeover"
            ? runtime.board.takeover({ callId: call.id, listenerId, sessionId: session.id })
            : runtime.board.handback({ callId: call.id, listenerId, sessionId: session.id });
        if (!outcome.ok) {
          socket.send(JSON.stringify({ type: "error", message: outcome.error }));
          return;
        }
        if (message.type === "takeover") {
          socket.send(JSON.stringify({ type: "takeover", ok: true, callId: call.id }));
        } else {
          socket.send(JSON.stringify({ type: "handback", ok: true, callId: call.id, reason: "owner" }));
        }
        return;
      }
      if (message.type !== "listen" || typeof message.callId !== "string" || !message.callId) return;
      const call = runtime.store.getCall(message.callId);
      if (!call || !LIVE_STATUSES.has(call.status)) {
        socket.send(JSON.stringify({ type: "error", message: "That call is not live." }));
        return;
      }
      const result = runtime.hub.listen(listenerId, call.id);
      if (!result.ok) {
        socket.send(JSON.stringify({ type: "error", message: result.error }));
        return;
      }
      const lines = runtime.store.listTranscript(call.id).map((line) => ({
        itemId: line.itemId,
        speaker: line.speaker,
        text: line.text,
        createdAt: line.createdAt,
      }));
      socket.send(JSON.stringify({ type: "transcript", callId: call.id, lines }));
      socket.send(JSON.stringify({ type: "listening", callId: call.id }));
      if (runtime.soundboard) socket.send(JSON.stringify(runtime.soundboard.stateMessage(call.id)));
    });
    socket.on("close", () => {
      clearInterval(timer);
      release();
    });
    socket.on("error", () => {
      clearInterval(timer);
      release();
    });
  });
  return {
    wss,
    handleUpgrade(req, socket, head) {
      if (!portalHostOk(runtime, req.headers.host)) {
        rejectUpgrade(socket, 404, "Not Found");
        return;
      }
      const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      if (!originOk(runtime, origin)) {
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
      const cookie = typeof req.headers.cookie === "string" ? req.headers.cookie : undefined;
      const session = runtime.sessions.read(cookie);
      if (!session) {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      (req as IncomingMessage & { [PORTAL_SESSION]?: { id: string; csrf: string } })[PORTAL_SESSION] = session;
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    },
  };
}

export type { PortalLine };
