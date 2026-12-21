import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocketServer } from "ws";
import WebSocket from "ws";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { createApp } from "../src/http/app.js";
import { attachSockets } from "../src/http/upgrade.js";
import { cookieIsSecure, createRateLimit, createSessionStore, portalCookie, PORTAL_SESSION_MS, secretMatch } from "../src/portal/auth.js";
import { attachPortalSocket, createPortalRuntime, type PortalCrypto } from "../src/portal/routes.js";
import { createChallengeStore } from "../src/portal/webauthn.js";
import type { Logger } from "../src/logger.js";
import { harness, httpFetch, listen, quietLog, testEnv } from "./helpers.js";

const SETUP = "portal-setup-token-value-123456";
const SECRET = "portal-session-secret-value-32chars";

const ORIGIN = "https://calls.example.com";
const HOST = "calls.example.com";
const authInputs: { allowCredentials?: unknown }[] = [];

function portalEnv(extra: NodeJS.ProcessEnv = {}) {
  return testEnv({
    LIVE_PORTAL_ENABLED: "true",
    PORTAL_SETUP_TOKEN: SETUP,
    PORTAL_SESSION_SECRET: SECRET,
    PORTAL_ORIGIN: ORIGIN,
    PORTAL_REGISTRATION_OPEN: "true",
    ...extra,
  });
}

function clientData(challenge: string, type: string): string {
  return Buffer.from(JSON.stringify({ type, challenge, origin: "https://calls.example.com" })).toString("base64url");
}

function registrationBody(challenge: string): RegistrationResponseJSON {
  return {
    id: "cred-1",
    rawId: "cred-1",
    type: "public-key",
    response: {
      clientDataJSON: clientData(challenge, "webauthn.create"),
      attestationObject: "AA",
    },
    clientExtensionResults: {},
  } as RegistrationResponseJSON;
}

function loginBody(challenge: string): AuthenticationResponseJSON {
  return {
    id: "cred-1",
    rawId: "cred-1",
    type: "public-key",
    response: {
      clientDataJSON: clientData(challenge, "webauthn.get"),
      authenticatorData: "AA",
      signature: "AA",
    },
    clientExtensionResults: {},
  } as AuthenticationResponseJSON;
}

function mockCrypto(
  verifiedLogin = true,
  credentialId = "cred-1",
  registrationInputs?: { excludeCredentials?: { id: string }[] }[],
): PortalCrypto {
  let n = 0;
  return {
    async generateRegistrationOptions(input: { excludeCredentials?: { id: string }[] }) {
      n += 1;
      registrationInputs?.push(input);
      return {
        challenge: `reg-${n}`,
        rp: { name: "Grok Call Portal", id: "calls.example.com" },
        user: { id: "aa", name: "owner", displayName: "The owner" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        timeout: 60000,
        attestation: "none",
        excludeCredentials: [],
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
      };
    },
    async verifyRegistrationResponse() {
      return {
        verified: true,
        registrationInfo: {
          fmt: "none",
          aaguid: "00000000-0000-0000-0000-000000000000",
          credential: { id: credentialId, publicKey: Uint8Array.from([1, 2, 3, 4]), counter: 0 },
          credentialType: "public-key",
          attestationObject: new Uint8Array(),
          userVerified: true,
          credentialDeviceType: "multiDevice",
          credentialBackedUp: false,
          origin: "https://calls.example.com",
        },
      };
    },
    async generateAuthenticationOptions(input: { allowCredentials?: unknown }) {
      n += 1;
      authInputs.push(input);
      return {
        challenge: `login-${n}`,
        timeout: 60000,
        rpId: "calls.example.com",
        userVerification: "required",
        allowCredentials: [],
      };
    },
    async verifyAuthenticationResponse() {
      return {
        verified: verifiedLogin,
        authenticationInfo: {
          credentialID: "cred-1",
          newCounter: 1,
          userVerified: true,
          credentialDeviceType: "multiDevice",
          credentialBackedUp: false,
          origin: "https://calls.example.com",
          rpID: "calls.example.com",
        },
      };
    },
  } as PortalCrypto;
}

async function serve(crypto?: PortalCrypto, env = portalEnv(), log: Logger = quietLog()) {
  const box = harness({ env });
  const runtime = createPortalRuntime({ env, store: box.store, log, crypto });
  const app = createApp({ env, store: box.store, calls: box.calls, portal: runtime });
  const server = http.createServer(app);
  const twilioWss = new WebSocketServer({ noServer: true });
  attachSockets(server, { twilioWss, portal: attachPortalSocket(runtime) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    runtime,
    calls: box.calls,
    store: box.store,
    request: (
      path: string,
      init: { method?: string; headers?: Record<string, string>; body?: string; host?: string } = {},
    ) =>
      httpFetch(`${base}${path}`, {
        method: init.method,
        body: init.body,
        headers: { host: init.host ?? HOST, ...(init.headers ?? {}) },
      }),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function cookieFrom(response: { headers: { getSetCookie(): string[] } }): string {
  const set = response.headers.getSetCookie();
  assert.ok(set.length > 0);
  return set[0]?.split(";")[0] ?? "";
}

test("the portal stays off unless LIVE_PORTAL_ENABLED is set", async () => {
  assert.equal(testEnv().LIVE_PORTAL_ENABLED, false);
  assert.equal(testEnv().PORTAL_REGISTRATION_OPEN, false);
  assert.throws(
    () => testEnv({ LIVE_PORTAL_ENABLED: "true", PUBLIC_BASE_URL: "http://localhost:43123", PORTAL_SESSION_SECRET: SECRET }),
    /PORTAL_ORIGIN/,
  );
  // Auto-derives PORTAL_ORIGIN from https PUBLIC_BASE_URL when unset:
  assert.equal(
    testEnv({ LIVE_PORTAL_ENABLED: "true", PUBLIC_BASE_URL: ORIGIN, PORTAL_SESSION_SECRET: SECRET }).PORTAL_ORIGIN,
    ORIGIN,
  );
  assert.throws(
    () => testEnv({ LIVE_PORTAL_ENABLED: "true", PORTAL_ORIGIN: ORIGIN }),
    /PORTAL_SESSION_SECRET/,
  );
  assert.doesNotThrow(() => testEnv({ PORTAL_REGISTRATION_OPEN: "true" }));
  assert.doesNotThrow(() => testEnv({ PORTAL_REGISTRATION_OPEN: "true", PORTAL_SETUP_TOKEN: "short" }));
  assert.doesNotThrow(() =>
    testEnv({
      LIVE_PORTAL_ENABLED: "true",
      PORTAL_SESSION_SECRET: SECRET,
      PORTAL_ORIGIN: ORIGIN,
    }),
  );
  assert.throws(
    () =>
      testEnv({
        LIVE_PORTAL_ENABLED: "true",
        PORTAL_REGISTRATION_OPEN: "true",
        PORTAL_SESSION_SECRET: SECRET,
        PORTAL_ORIGIN: ORIGIN,
      }),
    /PORTAL_SETUP_TOKEN/,
  );
  assert.throws(
    () =>
      testEnv({
        LIVE_PORTAL_ENABLED: "true",
        PORTAL_REGISTRATION_OPEN: "true",
        PORTAL_SESSION_SECRET: SECRET,
        PORTAL_ORIGIN: ORIGIN,
        PORTAL_SETUP_TOKEN: "short",
      }),
    /PORTAL_SETUP_TOKEN/,
  );
  assert.throws(
    () =>
      testEnv({
        LIVE_PORTAL_ENABLED: "true",
        PORTAL_SESSION_SECRET: SECRET,
        PORTAL_ORIGIN: "https://calls.example.com/",
      }),
    /trailing slash/,
  );
  assert.equal(
    testEnv({
      LIVE_PORTAL_ENABLED: "true",
      PORTAL_SESSION_SECRET: SECRET,
      PORTAL_ORIGIN: "https://call.example.com",
      PORTAL_RP_ID: "example.com",
    }).PORTAL_RP_ID,
    "example.com",
  );
  assert.equal(secretMatch("nope", SETUP), false);
  assert.equal(secretMatch(SETUP, SETUP), true);
  assert.equal(cookieIsSecure("127.0.0.1:43123"), false);
  assert.match(portalCookie("abc.def", true), /Secure/);
  assert.match(portalCookie("abc.def", true), /HttpOnly/);
  assert.match(portalCookie("abc.def", true), /SameSite=Strict/);
  assert.match(portalCookie("abc.def", true), /Path=\/portal/);
  assert.doesNotMatch(portalCookie("abc.def", false), /Secure/);

  const box = harness();
  const server = await listen(box.app);
  try {
    const missing = await fetch(`${server.base}/portal`);
    assert.equal(missing.status, 404);
    const calls = await fetch(`${server.base}/portal/calls`);
    assert.equal(calls.status, 404);
  } finally {
    await server.close();
    box.store.close();
  }
});

test("a passkey session is required, and the setup token does not sign you in", async () => {
  const live = await serve(mockCrypto());
  try {
    const page = await live.request(`/portal`);
    assert.equal(page.status, 200);
    const html = await page.text();
    const script = await (await live.request(`/portal/app.js`)).text();
    assert.match(script, /fetch\("\/portal\/session"/);
    assert.match(script, /response\.status === 401/);
    assert.match(script, /showLogin\(\)/);
    assert.match(html, /Sign in with a passkey/);
    assert.match(html, /src="\/portal\/app\.js"/);
    const csp = page.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self'/);
    assert.equal(csp.includes("'unsafe-inline'"), true);
    assert.equal(csp.includes("script-src 'self' 'unsafe-inline'"), false);
    assert.equal(html.includes(SETUP), false);
    assert.equal(html.includes(SECRET), false);
    const wrongHost = await live.request(`/portal`, { host: "evil.example" });
    assert.equal(wrongHost.status, 404);

    const bare = await live.request(`/portal/register/options`, {
      method: "POST",
      headers: { origin: ORIGIN },
    });
    assert.equal(bare.status, 401);
    assert.equal(bare.headers.getSetCookie().some((row) => row.includes("portal_session=")), false);

    const options = await live.request(`/portal/register/options`, {
      method: "POST",
      headers: { origin: ORIGIN, "x-portal-setup-token": SETUP },
    });
    assert.equal(options.status, 200);
    const created = (await options.json()) as { challenge: string };
    const registered = await live.request(`/portal/register/verify`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", "x-portal-setup-token": SETUP },
      body: JSON.stringify(registrationBody(created.challenge)),
    });
    assert.equal(registered.status, 200);
    assert.equal(registered.headers.getSetCookie().length, 0);
    assert.equal(live.store.listPortalCredentials().length, 1);

    const again = await live.request(`/portal/register/verify`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", "x-portal-setup-token": SETUP },
      body: JSON.stringify(registrationBody(created.challenge)),
    });
    assert.equal(again.status, 400);
    assert.equal(again.headers.getSetCookie().length, 0);
    assert.equal(live.store.listPortalCredentials().length, 1);

    const unsigned = await live.request(`/portal/calls`);
    assert.equal(unsigned.status, 401);

    const loginOptions = await live.request(`/portal/login/options`, { method: "POST" });
    const login = (await loginOptions.json()) as { challenge: string };
    const signed = await live.request(`/portal/login/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(loginBody(login.challenge)),
    });
    assert.equal(signed.status, 200);
    const cookie = cookieFrom(signed);
    assert.match(signed.headers.getSetCookie()[0] ?? "", /HttpOnly/);
    assert.match(signed.headers.getSetCookie()[0] ?? "", /SameSite=Strict/);
    assert.match(signed.headers.getSetCookie()[0] ?? "", /Secure/);
    assert.deepEqual(authInputs.at(-1)?.allowCredentials, []);
    const reused = await live.request(`/portal/login/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(loginBody(login.challenge)),
    });
    assert.equal(reused.status, 400);

    const placed = await live.calls.placePersonal({
      to: "+17135551212",
      recipient: "the host stand",
      goal: "Book a table for two on Friday at 7pm.",
    });
    assert.equal(placed.httpStatus, 201);
    const listed = await live.request(`/portal/calls`, { headers: { cookie } });
    assert.equal(listed.status, 200);
    const body = (await listed.json()) as { calls: { id: string; recipient: string; phone: string; type: string; voice: string }[] };
    const text = JSON.stringify(body);
    assert.equal(text.includes("streamToken"), false);
    assert.equal(text.includes("consent"), false);
    assert.equal(body.calls.some((call) => call.id === placed.body.id && call.recipient === "the host stand"), true);
    assert.equal(body.calls.find((call) => call.id === placed.body.id)?.type, "personal");

    const denied = await new Promise<number>((resolve) => {
      const socket = new WebSocket(`${live.base.replace(/^http/, "ws")}/portal/stream`, {
        headers: { host: HOST, origin: ORIGIN },
      });
      socket.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      socket.on("open", () => resolve(101));
      socket.on("error", () => undefined);
    });
    assert.equal(denied, 401);

    const frames: Buffer[] = [];
    const messages: { type?: string; callId?: string; lines?: unknown[] }[] = [];
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`${live.base.replace(/^http/, "ws")}/portal/stream`, {
        headers: { cookie, host: HOST, origin: ORIGIN },
      });
      socket.on("message", (data, isBinary) => {
        if (isBinary) {
          frames.push(Buffer.from(data as Buffer));
          if (frames.length === 1) socket.close();
          return;
        }
        const message = JSON.parse(data.toString()) as { type?: string; callId?: string; lines?: unknown[] };
        messages.push(message);
        if (message.type === "calls") socket.send(JSON.stringify({ type: "listen", callId: placed.body.id }));
        if (message.type === "listening") {
          live.runtime.hub.pushAudio(placed.body.id, 0, Buffer.from([8, 9]).toString("base64"));
          live.runtime.hub.pushAudio(placed.body.id, 1, Buffer.from([3]).toString("base64"));
        }
      });
      socket.on("close", () => resolve());
      socket.on("error", reject);
    });
    assert.equal(messages.some((message) => message.type === "transcript" && message.callId === placed.body.id), true);
    assert.equal(frames.length >= 1, true);
    assert.equal(frames[0]?.[0], 0);
    let events: string[] = [];
    for (let attempt = 0; attempt < 20; attempt += 1) {
      events = live.store.listEvents(placed.body.id).map((event) => event.type);
      if (events.includes("portal_listen_stop")) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(events.includes("portal_listen_start"), true);
    assert.equal(events.includes("portal_listen_stop"), true);
  } finally {
    await live.close();
    live.store.close();
  }
});

test("a forged passkey is rejected by the real verifier", async () => {
  const live = await serve();
  try {
    const options = await live.request(`/portal/register/options`, {
      method: "POST",
      headers: { origin: ORIGIN, "x-portal-setup-token": SETUP, "x-forwarded-for": "198.51.100.20" },
    });
    assert.equal(options.status, 200);
    const created = (await options.json()) as { challenge: string };
    const forged = await live.request(`/portal/register/verify`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "x-portal-setup-token": SETUP,
        "x-forwarded-for": "198.51.100.20",
      },
      body: JSON.stringify(registrationBody(created.challenge)),
    });
    assert.equal(forged.status, 401);
    assert.equal(live.store.listPortalCredentials().length, 0);
    assert.equal(forged.headers.getSetCookie().length, 0);
  } finally {
    await live.close();
    live.store.close();
  }
});

test("repeated passkey failures are rate limited", async () => {
  const live = await serve(mockCrypto(false));
  try {
    const ip = { "x-forwarded-for": "198.51.100.8" };
    const registered = await live.request(`/portal/register/options`, {
      method: "POST",
      headers: { ...ip, origin: ORIGIN, "x-portal-setup-token": SETUP },
    });
    const created = (await registered.json()) as { challenge: string };
    const saved = await live.request(`/portal/register/verify`, {
      method: "POST",
      headers: { ...ip, origin: ORIGIN, "content-type": "application/json", "x-portal-setup-token": SETUP },
      body: JSON.stringify(registrationBody(created.challenge)),
    });
    assert.equal(saved.status, 200);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const options = await live.request(`/portal/login/options`, { method: "POST", headers: ip });
      assert.equal(options.status, 200);
      const login = (await options.json()) as { challenge: string };
      const failed = await live.request(`/portal/login/verify`, {
        method: "POST",
        headers: { ...ip, "content-type": "application/json" },
        body: JSON.stringify(loginBody(login.challenge)),
      });
      assert.equal(failed.status, 401);
    }
    const blocked = await live.request(`/portal/login/options`, { method: "POST", headers: ip });
    assert.equal(blocked.status, 429);
  } finally {
    await live.close();
    live.store.close();
  }
});

test("registration stays closed unless it is open, and a duplicate passkey is rejected", async () => {
  const closed = await serve(
    mockCrypto(),
    portalEnv({ PORTAL_REGISTRATION_OPEN: "false" }),
  );
  try {
    const session = closed.runtime.sessions.issue(true);
    const cookie = session.cookie.split(";")[0] ?? "";
    const denied = await closed.request(`/portal/register/options`, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "x-portal-setup-token": SETUP },
    });
    assert.equal(denied.status, 403);
    assert.match(await denied.text(), /Registration is closed/);
    const deniedVerify = await closed.request(`/portal/register/verify`, {
      method: "POST",
      headers: {
        cookie,
        origin: ORIGIN,
        "content-type": "application/json",
        "x-portal-setup-token": SETUP,
      },
      body: JSON.stringify(registrationBody("closed")),
    });
    assert.equal(deniedVerify.status, 403);
    assert.match(await deniedVerify.text(), /Registration is closed/);
    assert.equal(closed.store.listPortalCredentials().length, 0);
    assert.equal(denied.headers.getSetCookie().length, 0);
    assert.equal(deniedVerify.headers.getSetCookie().length, 0);
  } finally {
    await closed.close();
    closed.store.close();
  }

  const live = await serve(mockCrypto());
  try {
    const first = await live.request(`/portal/register/options`, {
      method: "POST",
      headers: { origin: ORIGIN, "x-portal-setup-token": SETUP },
    });
    assert.equal(first.status, 200);
    const created = (await first.json()) as { challenge: string };
    const saved = await live.request(`/portal/register/verify`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", "x-portal-setup-token": SETUP },
      body: JSON.stringify(registrationBody(created.challenge)),
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.headers.getSetCookie().length, 0);
    assert.equal(live.store.listPortalEvents()[0]?.type, "portal_credential_added");
    assert.equal(live.store.listPortalEvents()[0]?.detail, "cred-1");

    const second = await live.request(`/portal/register/options`, {
      method: "POST",
      headers: { origin: ORIGIN, "x-portal-setup-token": SETUP },
    });
    assert.equal(second.status, 200);
    const again = (await second.json()) as { challenge: string };
    const duplicate = await live.request(`/portal/register/verify`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", "x-portal-setup-token": SETUP },
      body: JSON.stringify(registrationBody(again.challenge)),
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.headers.getSetCookie().length, 0);
    assert.equal(live.store.listPortalCredentials().length, 1);

    const loginOptions = await live.request(`/portal/login/options`, { method: "POST" });
    const login = (await loginOptions.json()) as { challenge: string };
    const signed = await live.request(`/portal/login/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(loginBody(login.challenge)),
    });
    const cookie = cookieFrom(signed);

    const logout = await live.request(`/portal/logout`, { method: "POST", headers: { cookie } });
    assert.equal(logout.status, 403);
    const signedOut = await live.request(`/portal/logout`, { method: "POST", headers: { cookie, origin: ORIGIN } });
    assert.equal(signedOut.status, 200);
  } finally {
    await live.close();
    live.store.close();
  }
});

test("registration open lets the setup token add a device with no session", async () => {
  const seen: { excludeCredentials?: { id: string }[] }[] = [];
  const live = await serve(mockCrypto(true, "cred-2", seen));
  try {
    live.store.savePortalCredential({
      id: "cred-1",
      publicKey: Uint8Array.from([9, 9, 9]),
      counter: 0,
      transports: null,
      createdAt: "2026-10-29T00:00:00.000Z",
    });

    const wrongOrigin = await live.request(`/portal/register/options`, {
      method: "POST",
      headers: { origin: "https://evil.example", "x-portal-setup-token": SETUP },
    });
    assert.equal(wrongOrigin.status, 403);
    assert.match(await wrongOrigin.text(), /Registration is closed/);
    const wrongVerify = await live.request(`/portal/register/verify`, {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
        "x-portal-setup-token": SETUP,
      },
      body: "{}",
    });
    assert.equal(wrongVerify.status, 403);
    assert.match(await wrongVerify.text(), /Registration is closed/);
    assert.equal(live.store.listPortalCredentials().length, 1);

    const ip = "198.51.100.40";
    const badToken = (path: string, token?: string) =>
      live.request(path, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          "x-forwarded-for": ip,
          ...(token === undefined ? {} : { "x-portal-setup-token": token }),
        },
        body: "{}",
      });
    assert.equal((await badToken(`/portal/register/options`, "wrong-setup-token-value")).status, 401);
    assert.equal((await badToken(`/portal/register/options`)).status, 401);
    assert.equal((await badToken(`/portal/register/verify`, "wrong-setup-token-value")).status, 401);
    assert.equal((await badToken(`/portal/register/verify`)).status, 401);
    assert.equal((await badToken(`/portal/register/options`, "wrong-setup-token-value")).status, 401);
    assert.equal((await badToken(`/portal/register/options`, "wrong-setup-token-value")).status, 401);
    assert.equal((await badToken(`/portal/register/options`, "wrong-setup-token-value")).status, 401);
    const limited = await badToken(`/portal/register/options`, "wrong-setup-token-value");
    assert.equal(limited.status, 429);
    assert.match(await limited.text(), /Setup token was not accepted/);
    const stillBlocked = await badToken(`/portal/register/options`, SETUP);
    assert.equal(stillBlocked.status, 429);
    assert.match(await stillBlocked.text(), /Too many attempts/);
    assert.equal(live.store.listPortalCredentials().length, 1);

    const options = await live.request(`/portal/register/options`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "x-portal-setup-token": SETUP,
        "x-forwarded-for": "198.51.100.41",
      },
    });
    assert.equal(options.status, 200);
    assert.equal(options.headers.getSetCookie().length, 0);
    assert.deepEqual(
      seen.at(-1)?.excludeCredentials?.map((row) => row.id),
      ["cred-1"],
    );
    const created = (await options.json()) as { challenge: string };
    const registered = await live.request(`/portal/register/verify`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "x-portal-setup-token": SETUP,
        "x-forwarded-for": "198.51.100.41",
      },
      body: JSON.stringify(registrationBody(created.challenge)),
    });
    assert.equal(registered.status, 200);
    assert.equal(registered.headers.getSetCookie().length, 0);
    assert.deepEqual(
      live.store.listPortalCredentials().map((row) => row.id),
      ["cred-1", "cred-2"],
    );
    assert.equal(live.runtime.sessions.size(), 0);
    assert.equal((await live.request(`/portal/session`)).status, 401);
    assert.equal((await live.request(`/portal/calls`)).status, 401);
  } finally {
    await live.close();
    live.store.close();
  }
});

test("option limits follow the proxy client and a sweep drops expired rows", async () => {
  const live = await serve(mockCrypto());
  try {
    for (let i = 0; i < 30; i += 1) {
      const response = await live.request(`/portal/login/options`, {
        method: "POST",
        headers: { "x-forwarded-for": `198.51.100.${i}, 203.0.113.5` },
      });
      assert.equal(response.status, 400);
    }
    const rotated = await live.request(`/portal/login/options`, {
      method: "POST",
      headers: { "x-forwarded-for": "198.51.100.99, 203.0.113.5" },
    });
    assert.equal(rotated.status, 429);
  } finally {
    await live.close();
    live.store.close();
  }

  const global = await serve(mockCrypto());
  try {
    for (let i = 0; i < 60; i += 1) {
      const response = await global.request(`/portal/login/options`, {
        method: "POST",
        headers: { "x-forwarded-for": `203.0.113.${i}` },
      });
      assert.equal(response.status, 400);
    }
    const overflow = await global.request(`/portal/login/options`, {
      method: "POST",
      headers: { "x-forwarded-for": "203.0.113.200" },
    });
    assert.equal(overflow.status, 429);
  } finally {
    await global.close();
    global.store.close();
  }

  let now = 0;
  const challenges = createChallengeStore(() => now);
  for (let i = 0; i < 101; i += 1) challenges.put("login", `c${i}`);
  assert.equal(challenges.size(), 100);
  assert.equal(challenges.take("login", "c0"), false);
  challenges.put("login", "soon");
  now = 5 * 60 * 1000;
  challenges.sweep();
  assert.equal(challenges.take("login", "soon"), false);

  const limit = createRateLimit(2, 1000, () => now);
  limit.hit("a");
  assert.equal(limit.size(), 1);
  now += 5000;
  limit.sweep();
  assert.equal(limit.size(), 0);

  const sessions = createSessionStore(SECRET, () => now);
  const issued = sessions.issue(true);
  assert.equal(sessions.size(), 1);
  now += PORTAL_SESSION_MS + 1;
  sessions.sweep();
  assert.equal(sessions.size(), 0);
  assert.equal(sessions.read(issued.cookie), null);
});

