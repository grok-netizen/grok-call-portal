import type { Timer } from "./takeover.js";

// BOB_SMOOTH_ENABLED (a review of this branch): the portal's socket had no heartbeat. A takeover is released when the
// socket closes or errors, so a page whose device dropped off the network without a close kept its hold for as long as
// the dead connection lived: Bob stayed muted, and no other tab could take the call over or hand it back. The server
// now pings each portal socket, and ends one that has not answered by the next ping. The close that follows releases
// the hold as a page's own close does, through the same grace.

/** How often a portal socket is pinged. One that has not answered by the next ping is ended. */
export const HEARTBEAT_MS = 10_000;

export interface HeartbeatSocket {
  ping(): void;
  terminate(): void;
  on(event: "pong", listener: () => void): void;
}

/** A repeating timer, so a test can drive the ticks itself. */
export type Every = (fn: () => void, ms: number) => Timer;

function everyMs(fn: () => void, ms: number): Timer {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return { cancel: () => clearInterval(timer) };
}

/**
 * Pings the socket every `intervalMs`, and ends it at the first ping it had not answered the one before. Returns the
 * watch, to cancel when the socket is let go.
 */
export function watchHeartbeat(socket: HeartbeatSocket, every: Every = everyMs, intervalMs = HEARTBEAT_MS): Timer {
  let answered = true;
  socket.on("pong", () => {
    answered = true;
  });
  const watch = every(() => {
    if (!answered) {
      watch.cancel();
      socket.terminate();
      return;
    }
    answered = false;
    try {
      socket.ping();
    } catch {
      // A socket already closing takes no ping. Its close releases the hold.
    }
  }, intervalMs);
  return watch;
}
