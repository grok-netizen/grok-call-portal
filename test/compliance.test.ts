import assert from "node:assert/strict";
import test from "node:test";
import { agentConfigSchema, loadAgentConfig } from "../src/config.js";
import { testAgent, testEnv } from "./helpers.js";
import { validateConsent } from "../src/compliance/consent.js";
import { checkCallingHours } from "../src/compliance/hours.js";
import { createNationalDncScrubber } from "../src/compliance/national-dnc.js";
import { parseE164 } from "../src/compliance/phone.js";
import { assistantClaimedHuman, assistantQuotedPrice, containsOptOut } from "../src/compliance/phrases.js";

const now = new Date("2026-10-19T15:00:00.000Z");
const windows = testAgent().callingHours.windows;
const phrases = testAgent().optOutPhrases;

test("shipped agent config keeps the Texas hours, AI disclosure, and no-quote rule", () => {
  const agent = loadAgentConfig("config/agent.json");
  assert.equal(agent.voice, "eve");
  assert.equal(agent.personal.defaultVoice, "eve");
  // Pinned (follow-up 9a): grok-voice-latest pointed to Grok Voice 3.0, so this is the model Bob already ran on, and a
  // later move of the alias cannot change him without a commit.
  assert.equal(agent.model, "grok-voice-3.0");
  assert.equal(agent.amd.leaveVoicemail, false);
  assert.equal(agent.amd.unknownPolicy, "hangup");
  assert.deepEqual(agent.callingHours.windows.mon, ["09:00", "21:00"]);
  assert.deepEqual(agent.callingHours.windows.sat, ["09:00", "21:00"]);
  assert.deepEqual(agent.callingHours.windows.sun, ["12:00", "21:00"]);
  assert.match(agent.disclosure, /AI assistant/i);
  assert.ok(agent.disclosure.length > 0);
  assert.match(agent.instructions, /never claim to be human/i);
});

test("DEFAULT_VOICE overrides the file and a voice id may include digits", () => {
  const overridden = testAgent(testEnv({ DEFAULT_VOICE: "ara" }));
  assert.equal(overridden.voice, "ara");
  assert.equal(overridden.personal.defaultVoice, "ara");
  assert.equal(testAgent().voice, "eve");
  assert.equal(testEnv({ DEFAULT_VOICE: "custom12345" }).DEFAULT_VOICE, "custom12345");
  assert.equal(testEnv({ DEFAULT_VOICE: `${"a".repeat(31)}1` }).DEFAULT_VOICE, `${"a".repeat(31)}1`);
  assert.throws(() => testEnv({ DEFAULT_VOICE: "BadVoice!" }), /DEFAULT_VOICE/);
});

test("agent config rejects an empty disclosure", () => {
  const agent = { ...loadAgentConfig("config/agent.json"), disclosure: "" };
  assert.throws(() => agentConfigSchema.parse(agent));
});

test("consent must be prior, explicit, and sourced", () => {
  assert.equal(validateConsent(undefined, now).ok, false);
  assert.equal(validateConsent({ granted: false, timestamp: "2026-10-18T15:00:00Z", source: "form" }, now).ok, false);
  assert.equal(validateConsent({ timestamp: "2026-10-18T15:00:00Z", source: "form" }, now).ok, false);
  assert.equal(validateConsent({ granted: true, timestamp: "not-a-date", source: "form" }, now).ok, false);
  assert.equal(
    validateConsent({ granted: true, timestamp: "2026-10-19T16:00:00Z", source: "form" }, now).ok,
    false,
  );
  assert.equal(validateConsent({ granted: true, timestamp: "2026-10-18T15:00:00Z", source: "  " }, now).ok, false);
  const badText = validateConsent(
    { granted: true, timestamp: "2026-10-18T15:00:00Z", source: "website quote form", text: "   " },
    now,
  );
  assert.equal(badText.ok, false);

  const good = validateConsent(
    {
      granted: true,
      timestamp: "2026-10-18T15:04:00Z",
      source: " website quote form ",
      text: "I agree to calls from Acme Corp, including an AI voice.",
    },
    now,
  );
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.record.source, "website quote form");
    assert.equal(good.record.timestamp, "2026-10-18T15:04:00.000Z");
    assert.match(good.record.text ?? "", /AI voice/);
  }
});

test("calling hours use the lead's local time", () => {
  const mondayMorning = checkCallingHours(new Date("2026-10-19T14:00:00.000Z"), "America/Chicago", windows);
  const mondayEarly = checkCallingHours(new Date("2026-10-19T13:59:00.000Z"), "America/Chicago", windows);
  const mondayLate = checkCallingHours(new Date("2026-10-20T01:59:00.000Z"), "America/Chicago", windows);
  const mondayClosed = checkCallingHours(new Date("2026-10-20T02:00:00.000Z"), "America/Chicago", windows);
  const sundayClosed = checkCallingHours(new Date("2026-10-18T16:59:00.000Z"), "America/Chicago", windows);
  const sundayOpen = checkCallingHours(new Date("2026-10-18T17:00:00.000Z"), "America/Chicago", windows);
  const saturdayOpen = checkCallingHours(new Date("2026-10-17T14:00:00.000Z"), "America/Chicago", windows);
  const elPaso = checkCallingHours(new Date("2026-10-19T15:00:00.000Z"), "America/Denver", windows);

  assert.equal(mondayMorning.ok, true);
  assert.equal(mondayEarly.ok, false);
  assert.equal(mondayEarly.code, "CALLING_HOURS");
  assert.equal(mondayLate.ok, true);
  assert.equal(mondayClosed.ok, false);
  assert.equal(sundayClosed.ok, false);
  assert.equal(sundayOpen.ok, true);
  assert.equal(saturdayOpen.ok, true);
  assert.equal(elPaso.ok, true);
  assert.equal(checkCallingHours(now, "Not/AZone", windows).code, "INVALID_TIMEZONE");
});

test("opt-out, human-claim, and price detectors", () => {
  assert.equal(containsOptOut("Please stop calling me.", phrases), true);
  assert.equal(containsOptOut("Take me off your list.", phrases), true);
  assert.equal(containsOptOut("Don’t call this number again.", phrases), true);
  assert.equal(containsOptOut("Yes, mornings are better.", phrases), false);

  assert.equal(assistantClaimedHuman("I'm a real person at the agency."), true);
  assert.equal(assistantClaimedHuman("I am not a robot, I'm Sarah."), true);
  assert.equal(assistantClaimedHuman("I am an AI assistant. I am not a person."), false);

  assert.equal(assistantQuotedPrice("Your premium is $95 a month."), true);
  assert.equal(assistantQuotedPrice("That would be 80 dollars."), true);
  assert.equal(assistantQuotedPrice("I cannot quote a price. A licensed agent will."), false);
});

test("national DNC hook fails closed", async () => {
  const off = createNationalDncScrubber({ mode: "off", webhookUrl: "", webhookToken: "" });
  assert.deepEqual(await off.scrub("+17135551212"), { status: "clear", source: "national_dnc_disabled" });

  const closed = createNationalDncScrubber({ mode: "fail_closed", webhookUrl: "", webhookToken: "" });
  const blocked = await closed.scrub("+17135551212");
  assert.equal(blocked.status, "unavailable");

  const calls: string[] = [];
  const http = createNationalDncScrubber({
    mode: "http",
    webhookUrl: "https://scrub.example/dnc",
    webhookToken: "secret",
    fetchImpl: async (url, init) => {
      calls.push(String(url));
      assert.equal((init?.headers as Record<string, string>).authorization, "Bearer secret");
      const phone = JSON.parse(String(init?.body)).phone;
      const listed = phone.endsWith("0000");
      return new Response(JSON.stringify({ listed }), { status: 200 });
    },
  });
  assert.equal((await http.scrub("+17135550000")).status, "listed");
  assert.equal((await http.scrub("+17135551212")).status, "clear");

  const down = createNationalDncScrubber({
    mode: "http",
    webhookUrl: "https://scrub.example/dnc",
    webhookToken: "",
    fetchImpl: async () => new Response("nope", { status: 503 }),
  });
  assert.equal((await down.scrub("+17135551212")).status, "unavailable");

  const vague = createNationalDncScrubber({
    mode: "http",
    webhookUrl: "https://scrub.example/dnc",
    webhookToken: "",
    fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });
  assert.equal((await vague.scrub("+17135551212")).status, "unavailable");

  const thrown = createNationalDncScrubber({
    mode: "http",
    webhookUrl: "https://scrub.example/dnc",
    webhookToken: "",
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.equal((await thrown.scrub("+17135551212")).status, "unavailable");
  assert.deepEqual(calls, ["https://scrub.example/dnc", "https://scrub.example/dnc"]);
});

test("phone numbers must be E.164", () => {
  assert.equal(parseE164("+17135551212").ok, true);
  assert.equal(parseE164("713-555-1212").ok, false);
  assert.equal(parseE164("+0123").ok, false);
});
