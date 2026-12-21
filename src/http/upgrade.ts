import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocketServer } from "ws";

export interface PortalUpgrade {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
}

export function attachSockets(
  server: Server,
  input: { twilioWss: WebSocketServer; portal: PortalUpgrade | null },
): void {
  server.on("upgrade", (req, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname === "/twilio/stream") {
      input.twilioWss.handleUpgrade(req, socket, head, (ws) => {
        input.twilioWss.emit("connection", ws, req);
      });
      return;
    }
    if (pathname === "/portal/stream" && input.portal) {
      input.portal.handleUpgrade(req, socket, head);
      return;
    }
    socket.destroy();
  });
}
