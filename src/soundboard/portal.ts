import type { Express, RequestHandler } from "express";
import type { AppEnv } from "../config.js";
import type { Store } from "../db.js";
import type { Logger } from "../logger.js";
import type { PortalHub } from "../portal/bridge.js";
import { SoundboardBoard } from "./board.js";
import { loadClipLibrary, type ClipLibrary } from "./clips.js";

/**
 * The portal side of the soundboard: built only when PORTAL_SOUNDBOARD_ENABLED is exactly
 * "true" (and the live portal is on). Off, none of this is mounted and the page has no panel.
 */
export function createPortalSoundboard(input: {
  env: AppEnv;
  store: Store;
  log: Logger;
  hub: () => PortalHub;
  library?: ClipLibrary;
}): SoundboardBoard | null {
  if (!input.env.PORTAL_SOUNDBOARD_ENABLED) return null;
  const library = input.library ?? loadClipLibrary(input.log);
  if (library.clips.length === 0) {
    input.log.warn("portal soundboard has no clips and stays off", {});
    return null;
  }
  input.log.info("portal soundboard on", { clips: library.clips.length });
  return new SoundboardBoard({
    library,
    log: input.log,
    notify: (callId, message) => input.hub().pushJson(callId, message),
    transferActive: (callId) => {
      const call = input.store.getCall(callId);
      return call?.transferStatus === "dialing" || call?.transferStatus === "answered";
    },
  });
}

/**
 * GET /portal/soundboard/:id.mp3, for "Preview here only". The id is only ever a key into the
 * library, never part of a path. It needs a portal sign-in.
 */
export function mountSoundboardPreview(app: Express, board: SoundboardBoard, requireSession: RequestHandler): void {
  app.get("/portal/soundboard/:id.mp3", requireSession, (req, res) => {
    const mp3 = board.library.preview(req.params.id);
    if (!mp3) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(mp3);
  });
}

/**
 * soundboard_play and soundboard_stop from a portal socket. Same checks as Take over: the
 * passkey session's page origin and per-session token, a live call, and a listen seat on
 * that call (so another call's id is refused). False when the message is not one of these.
 */
export function soundboardSocketMessage(input: {
  board: SoundboardBoard;
  message: { type?: unknown; callId?: unknown; clipId?: unknown; csrf?: unknown };
  listenerId: string;
  /** The portal session, for the cooldown. */
  owner: string;
  authorize: (csrf: unknown) => boolean;
  callLive: (callId: string) => boolean;
  listening: (listenerId: string, callId: string) => boolean;
  send: (message: unknown) => void;
}): boolean {
  const { message } = input;
  if (message.type !== "soundboard_play" && message.type !== "soundboard_stop") return false;
  if (!input.authorize(message.csrf)) {
    input.send({ type: "error", message: "That action was not authorized." });
    return true;
  }
  if (typeof message.callId !== "string" || !message.callId) return true;
  const callId = message.callId;
  if (!input.callLive(callId)) {
    input.send({ type: "error", message: "That call is not live." });
    return true;
  }
  if (!input.listening(input.listenerId, callId)) {
    input.send({ type: "soundboard_denied", callId, reason: "not_listening" });
    return true;
  }
  try {
    if (message.type === "soundboard_stop") input.board.stop(callId);
    else input.send(input.board.play({ callId, owner: input.owner, clipId: message.clipId }));
  } catch {
    // A sound must not take the portal socket, or the call, down with it.
    input.send({ type: "error", message: "The sound could not play." });
  }
  return true;
}
