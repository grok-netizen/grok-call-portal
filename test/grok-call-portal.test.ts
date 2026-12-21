import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { loadEnv } from "../src/config.js";
import { createApp } from "../src/http/app.js";
import { loadClipLibrary } from "../src/soundboard/clips.js";
import { harness, httpFetch, quietLog, testEnv } from "./helpers.js";

async function startTestServer(envOverrides: NodeJS.ProcessEnv = {}) {
  const env = testEnv(envOverrides);
  const box = harness({ env });
  const app = createApp({ env, store: box.store, calls: box.calls });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    env,
    box,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("RAILWAY_PUBLIC_DOMAIN auto-derives PUBLIC_BASE_URL and PORTAL_ORIGIN", () => {
  const env = loadEnv({
    API_AUTH_TOKEN: "test-api-token-12345",
    RAILWAY_PUBLIC_DOMAIN: "my-caller.up.railway.app",
    LIVE_PORTAL_ENABLED: "true",
    PORTAL_SESSION_SECRET: "a".repeat(32),
  });
  assert.equal(env.PUBLIC_BASE_URL, "https://my-caller.up.railway.app");
  assert.equal(env.PORTAL_ORIGIN, "https://my-caller.up.railway.app");
  assert.equal(env.PORTAL_RP_ID, "my-caller.up.railway.app");
});

test("parameterized env vars (OWNER_NAME, ASSISTANT_NAME, PORTAL_TITLE, PORTAL_RP_NAME, DEFAULT_VOICE_ID) and 30-day default retention", () => {
  const env = loadEnv({
    API_AUTH_TOKEN: "test-api-token-12345",
    PUBLIC_BASE_URL: "https://caller.example.com",
    OWNER_NAME: "Jordan",
    ASSISTANT_NAME: "Sam",
    PORTAL_TITLE: "Jordan Calls",
    PORTAL_RP_NAME: "Jordan Call Portal",
    DEFAULT_VOICE_ID: "ara",
  });
  assert.equal(env.OWNER_NAME, "Jordan");
  assert.equal(env.PERSONAL_ON_BEHALF_OF, "Jordan");
  assert.equal(env.ASSISTANT_NAME, "Sam");
  assert.equal(env.PERSONAL_PERSONA_NAME, "Sam");
  assert.equal(env.PORTAL_TITLE, "Jordan Calls");
  assert.equal(env.PORTAL_RP_NAME, "Jordan Call Portal");
  assert.equal(env.DEFAULT_VOICE, "ara");
  assert.equal(env.TRANSCRIPT_RETENTION_DAYS, 30);

  const disabled = loadEnv({
    API_AUTH_TOKEN: "test-api-token-12345",
    PUBLIC_BASE_URL: "https://caller.example.com",
    TRANSCRIPT_RETENTION_DAYS: "0",
  });
  assert.equal(disabled.TRANSCRIPT_RETENTION_DAYS, 0);
});

test("security headers, /health service name, /admin branding & token key, and removed agency routes", async () => {
  const srv = await startTestServer({ PORTAL_TITLE: "Acme Call Portal" });
  try {
    const health = await httpFetch(`${srv.base}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("x-content-type-options"), "nosniff");
    assert.equal(health.headers.get("x-frame-options"), "DENY");
    assert.equal(health.headers.get("referrer-policy"), "no-referrer");
    assert.ok((health.headers.get("permissions-policy") ?? "").includes("microphone=(self)"));
    const healthBody = (await health.json()) as { ok: boolean; service: string };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.service, "grok-call-portal");

    const admin = await httpFetch(`${srv.base}/admin`);
    assert.equal(admin.status, 200);
    const html = await admin.text();
    assert.match(html, /Acme Call Portal/);
    assert.match(html, /callPortalToken/);

    // Removed agency endpoints return 404
    const authHeaders = { authorization: `Bearer ${srv.env.API_AUTH_TOKEN}`, "content-type": "application/json" };
    const leadRes = await httpFetch(`${srv.base}/calls`, { method: "POST", headers: authHeaders, body: "{}" });
    assert.equal(leadRes.status, 404);
    const csRes = await httpFetch(`${srv.base}/client-service-calls`, { method: "POST", headers: authHeaders, body: "{}" });
    assert.equal(csRes.status, 404);

    // Personal call with synthetic 555 number works cleanly
    const placed = await httpFetch(`${srv.base}/personal-calls`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        to: "+15555550199",
        recipient: "Acme Bistro",
        on_behalf_of: "Jordan",
        goal: "Ask if they have a table for two at 7 PM tonight",
      }),
    });
    assert.equal(placed.status, 201);
    const callBody = (await placed.json()) as { id: string; type: string };
    assert.ok(callBody.id);
    assert.equal(callBody.type, "personal");
  } finally {
    await srv.close();
  }
});

test("MCP server exposes only the 7 personal-caller and portal tools", async () => {
  const srv = await startTestServer();
  try {
    const headers = {
      authorization: `Bearer ${srv.env.API_AUTH_TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const init = await httpFetch(`${srv.base}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
      }),
    });
    assert.equal(init.status, 200);
    const sessionId = init.headers.get("mcp-session-id");
    assert.ok(sessionId);

    const list = await httpFetch(`${srv.base}/mcp`, {
      method: "POST",
      headers: { ...headers, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(list.status, 200);
    const raw = await list.text();
    const jsonLine = raw.startsWith("{") ? raw : (raw.split("\n").find((l) => l.startsWith("data:")) ?? "").replace(/^data:\s*/, "");
    const parsed = JSON.parse(jsonLine) as { result: { tools: { name: string }[] } };
    const names = parsed.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "get_call",
      "get_call_transcript",
      "get_recording",
      "hangup_call",
      "list_calls",
      "place_call_and_wait",
      "place_personal_call",
    ]);
  } finally {
    await srv.close();
  }
});

test("soundboard loads empty default manifest cleanly", () => {
  const lib = loadClipLibrary(quietLog());
  assert.deepEqual(lib.clips, []);
  assert.equal(lib.get("anything"), null);
});
