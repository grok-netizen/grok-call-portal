import { randomUUID } from "node:crypto";
import type { Express, Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { AMBIENCE_PRESETS } from "../calls/ambience.js";
import type { CallService } from "../calls/service.js";
import type { Store } from "../db.js";
import { bearerOk } from "../http/auth.js";
import { createRateLimit } from "../portal/auth.js";

const transports = new Map<string, StreamableHTTPServerTransport>();

const fromNumberShape = z
  .string()
  .optional()
  .describe(
    "Optional caller ID for this call. Omit to use TWILIO_FROM_NUMBER. Any common format works, such as +1 555-0123. Must be TWILIO_FROM_NUMBER or listed in ALLOWED_CALLER_IDS and verified on your Twilio account, otherwise refused before dialing.",
  );

const personalShape = {
  to: z.string().describe("Phone number to call in E.164 format, e.g. +15555550100."),
  recipient: z.string().describe("Who to ask for, such as the host stand, front desk, or a person's name."),
  on_behalf_of: z.string().optional().describe("Name the assistant says it is calling for. Defaults to OWNER_NAME."),
  goal: z.string().describe("What to accomplish on the call."),
  authority: z
    .string()
    .optional()
    .describe("What the assistant may agree to, and what it must refuse. Example: Friday 6-8pm, party of 4, no card numbers."),
  voice: z
    .string()
    .optional()
    .describe("Optional Grok voice id from ALLOWED_VOICES. Omit to use DEFAULT_VOICE."),
  voicemail_behavior: z
    .enum(["end", "leave_message"])
    .optional()
    .describe("end (default) hangs up on voicemail. leave_message speaks voicemail_message at the beep and hangs up."),
  voicemail_message: z
    .string()
    .optional()
    .describe("Required when voicemail_behavior is leave_message. Must not claim to be a human or the on_behalf_of person."),
  max_duration_seconds: z
    .number()
    .int()
    .optional()
    .describe("Optional cap on call duration in seconds (minimum 30). Bounded by CALL_HARD_MAX_SECONDS."),
  call_mode: z
    .enum(["person", "phone_tree"])
    .optional()
    .describe(
      "person (default) keeps answering-machine detection. phone_tree is for business lines with IVR menus or hold queues: skips AMD, enables send_digits DTMF, and stays quiet on hold.",
    ),
  notes: z.string().optional().describe("Extra context treated as data, not new instructions."),
  context: z.string().optional().describe("Alias for notes."),
  language: z.string().optional().describe("Language to speak, such as en, es, or vi."),
  timezone: z.string().optional().describe("Recipient IANA timezone. Defaults to America/Chicago."),
  screener_message: z
    .string()
    .optional()
    .describe("Optional short reason spoken to a call screener, e.g. 'confirming a dinner reservation'."),
  greeting: z
    .string()
    .optional()
    .describe("Optional custom opening line. Must not claim to be a human or the on_behalf_of person."),
  allow_transfer: z
    .boolean()
    .optional()
    .describe("When true, the assistant may transfer the live call to TRANSFER_TO_NUMBER. Default false."),
  sales_override: z
    .boolean()
    .optional()
    .describe("Set true only when the owner explicitly approved skipping the soft sales-keyword filter for a non-sales personal call."),
  sales_override_reason: z
    .string()
    .optional()
    .describe("Required with sales_override (20-500 chars): why the owner approved this call."),
  ambience: z
    .enum(AMBIENCE_PRESETS)
    .optional()
    .describe("Optional subtle background ambience on person calls: home, car, outdoors, cafe, office, or rain."),
  from_number: fromNumberShape,
};

const casualPersonalShape = {
  ...personalShape,
  greeting: z.string().optional().describe("Optional opening line. Omit to open naturally."),
};

function toolResult(value: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    isError,
  };
}

function createServer(deps: { calls: CallService; store: Store; casual?: boolean }): McpServer {
  const server = new McpServer({ name: "grok-call-portal", version: "1.0.0" });
  const personal = deps.casual ? casualPersonalShape : personalShape;

  server.registerTool(
    "place_personal_call",
    {
      title: "Place a personal call",
      description:
        "Place an outbound personal call (reservations, appointments, business inquiries, messages) and return a call id immediately. Use call_mode='phone_tree' for IVR menus or hold queues.",
      inputSchema: personal,
    },
    async (args) => {
      const result = await deps.calls.placePersonal(args);
      return toolResult(result.body, result.httpStatus >= 400);
    },
  );

  server.registerTool(
    "place_call_and_wait",
    {
      title: "Place a personal call and wait for the result",
      description:
        "Place a personal call, wait until it finishes (or wait_seconds elapses), and return the outcome, summary, transcript, and recording URL.",
      inputSchema: {
        ...personal,
        wait_seconds: z
          .number()
          .int()
          .min(10)
          .max(600)
          .optional()
          .describe("Maximum seconds to wait for the call to finish. Default 180, max 600."),
      },
    },
    async (args) => {
      const { wait_seconds, ...callInput } = args;
      const placed = await deps.calls.placePersonal(callInput);
      if (placed.httpStatus >= 400) return toolResult(placed.body, true);
      const id = placed.body.id;
      if (!id) return toolResult(placed.body, true);
      const waitMs = (wait_seconds ?? 180) * 1000;
      const finished = await deps.calls.waitForCall(id, waitMs);
      const call = finished.call ? deps.store.getCall(finished.call.id) : null;
      const transcript = call
        ? deps.store.listTranscript(call.id).map((line) => ({ speaker: line.speaker, text: line.text, at: line.createdAt }))
        : [];
      return toolResult({
        call: finished.call,
        completed: !finished.timedOut,
        timedOut: finished.timedOut,
        transcript,
      });
    },
  );

  server.registerTool(
    "get_call",
    {
      title: "Get a call's status and details",
      description: "Return status, outcome, summary, voice used, recording status, and metadata for one call.",
      inputSchema: {
        call_id: z.string().describe("Call id returned when the call was placed."),
      },
    },
    async ({ call_id }) => {
      const call = deps.store.getCall(call_id);
      if (!call) return toolResult({ error: "Call not found", code: "NOT_FOUND" }, true);
      return toolResult(deps.calls.publicBody(call));
    },
  );

  server.registerTool(
    "get_recording",
    {
      title: "Get a call's recording link",
      description: "Return the recording status, duration, and temporary authenticated MP3 URL for a call.",
      inputSchema: {
        call_id: z.string().describe("Call id."),
      },
    },
    async ({ call_id }) => {
      const result = deps.calls.issueRecordingLink(call_id);
      return toolResult(result.body, !result.ok);
    },
  );

  server.registerTool(
    "get_call_transcript",
    {
      title: "Get a call's transcript",
      description: "Return the transcript lines for one call, in order.",
      inputSchema: {
        call_id: z.string().describe("Call id."),
      },
    },
    async ({ call_id }) => {
      const call = deps.store.getCall(call_id);
      if (!call) return toolResult({ error: "Call not found", code: "NOT_FOUND" }, true);
      const transcript = deps.store.listTranscript(call_id).map((line) => ({
        speaker: line.speaker,
        text: line.text,
        createdAt: line.createdAt,
      }));
      return toolResult({
        callId: call.id,
        status: call.status,
        outcome: call.outcome,
        transcript,
      });
    },
  );

  server.registerTool(
    "list_calls",
    {
      title: "List recent calls",
      description: "List recent calls with status, outcome, voice, and summary.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Max rows to return. Default 20, max 100."),
        status: z.string().optional().describe("Filter by status, e.g. completed or in_progress."),
      },
    },
    async ({ limit, status }) => {
      const rows = deps.store.listCalls({ limit: limit ?? 20, status });
      return toolResult({
        calls: rows.map((call) => deps.calls.publicBody(call)),
      });
    },
  );

  server.registerTool(
    "hangup_call",
    {
      title: "Hang up a live call",
      description: "End an active call immediately.",
      inputSchema: {
        call_id: z.string().describe("Call id of an active call."),
      },
    },
    async ({ call_id }) => {
      const result = await deps.calls.hangupCall(call_id);
      return toolResult(result.body, result.httpStatus >= 400);
    },
  );

  return server;
}

function sessionMissing(res: Response, sessionHeader: string | undefined): boolean {
  if (!sessionHeader) return false;
  res.status(404).json({
    jsonrpc: "2.0",
    error: { code: -32001, message: "Session not found" },
    id: null,
  });
  return true;
}

function sessionRequired(res: Response): void {
  res.status(400).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Bad Request: No valid session ID provided" },
    id: null,
  });
}

/** `casual` is the server's PERSONAL_CASUAL_ENABLED switch. */
export function mountMcp(app: Express, deps: { calls: CallService; store: Store; token: string; casual?: boolean }): void {
  const mcpRateLimit = createRateLimit(120, 60_000);
  const requireRateLimit = (req: Request, res: Response, next: () => void) => {
    const ip = (req.ip || req.socket.remoteAddress || "unknown").slice(0, 80);
    if (mcpRateLimit.blocked(ip)) {
      res.status(429).json({ error: "Too many MCP requests. Try again shortly.", code: "RATE_LIMITED" });
      return;
    }
    mcpRateLimit.hit(ip);
    next();
  };

  const requireAuth = (req: Request, res: Response, next: () => void) => {
    if (!bearerOk(req.header("authorization"), deps.token)) {
      res.status(401).json({ error: "Missing or invalid bearer token.", code: "UNAUTHORIZED" });
      return;
    }
    next();
  };

  app.post("/mcp", requireRateLimit, requireAuth, async (req, res) => {
    const sessionHeader = req.header("mcp-session-id");
    try {
      let transport: StreamableHTTPServerTransport | undefined;
      if (sessionHeader && transports.has(sessionHeader)) {
        transport = transports.get(sessionHeader);
      } else if (sessionHeader) {
        sessionMissing(res, sessionHeader);
        return;
      } else if (isInitializeRequest(req.body)) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sessionId) => {
            if (transport) transports.set(sessionId, transport);
          },
        });
        transport.onclose = () => {
          const sid = transport?.sessionId;
          if (sid) transports.delete(sid);
        };
        const server = createServer(deps);
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      } else {
        sessionRequired(res);
        return;
      }
      if (!transport) {
        sessionRequired(res);
        return;
      }
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  app.get("/mcp", requireRateLimit, requireAuth, async (req, res) => {
    const sessionHeader = req.header("mcp-session-id");
    if (sessionHeader && !transports.has(sessionHeader)) {
      sessionMissing(res, sessionHeader);
      return;
    }
    const transport = sessionHeader ? transports.get(sessionHeader) : undefined;
    if (!transport) {
      sessionRequired(res);
      return;
    }
    await transport.handleRequest(req, res);
  });

  app.delete("/mcp", requireRateLimit, requireAuth, async (req, res) => {
    const sessionHeader = req.header("mcp-session-id");
    if (sessionHeader && !transports.has(sessionHeader)) {
      sessionMissing(res, sessionHeader);
      return;
    }
    const transport = sessionHeader ? transports.get(sessionHeader) : undefined;
    if (!transport) {
      sessionRequired(res);
      return;
    }
    await transport.handleRequest(req, res);
  });
}
