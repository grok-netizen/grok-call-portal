import assert from "node:assert/strict";
import test from "node:test";
import { amdTerminal, decideAmd, decideAsyncAmd, machineDetectionMode } from "../src/calls/amd.js";
import { isUnverifiedCallerIdError, selectCallerId } from "../src/calls/caller-id.js";
import {
  canTransition,
  mapTwilioCallStatus,
  outcomeForTerminalStatus,
  transition,
} from "../src/calls/state.js";
import { hangupTwiml, streamTwiml } from "../src/http/twiml.js";
import { dialTwiml, transferEndedTwiml, transferFallbackTwiml, whisperTwiml } from "../src/calls/transfer.js";
import { streamUrl } from "../src/calls/twilio.js";

test("call status only moves forward, and terminal states stick", () => {
  assert.equal(canTransition("queued", "dialing"), true);
  assert.equal(canTransition("dialing", "ringing"), true);
  assert.equal(canTransition("ringing", "in_progress"), true);
  assert.equal(canTransition("in_progress", "voicemail"), true);
  assert.equal(canTransition("in_progress", "completed"), true);
  assert.equal(canTransition("completed", "ringing"), false);
  assert.equal(canTransition("voicemail", "completed"), false);
  assert.equal(canTransition("refused", "dialing"), false);

  assert.deepEqual(transition("completed", "ringing"), { status: "completed", changed: false, ignored: true });
  assert.deepEqual(transition("dialing", "no_answer"), { status: "no_answer", changed: true, ignored: false });
  assert.deepEqual(transition("ringing", "ringing"), { status: "ringing", changed: false, ignored: false });
});

test("Twilio statuses map onto our call states and outcomes", () => {
  assert.equal(mapTwilioCallStatus("initiated"), "dialing");
  assert.equal(mapTwilioCallStatus("ringing"), "ringing");
  assert.equal(mapTwilioCallStatus("in-progress"), "in_progress");
  assert.equal(mapTwilioCallStatus("answered"), "in_progress");
  assert.equal(mapTwilioCallStatus("no-answer"), "no_answer");
  assert.equal(mapTwilioCallStatus("busy"), "busy");
  assert.equal(mapTwilioCallStatus("canceled"), "canceled");
  assert.equal(mapTwilioCallStatus("completed"), "completed");
  assert.equal(mapTwilioCallStatus("mystery"), null);

  assert.equal(outcomeForTerminalStatus("voicemail"), "voicemail");
  assert.equal(outcomeForTerminalStatus("no_answer"), "no_answer");
  assert.equal(outcomeForTerminalStatus("busy"), "busy");
  assert.equal(outcomeForTerminalStatus("completed"), "unknown");
  assert.equal(outcomeForTerminalStatus("in_progress"), null);
});

test("AMD connects only humans, and hangs up on machines by default", () => {
  const hangup = { leaveVoicemail: false, unknownPolicy: "hangup" as const };
  const leave = { leaveVoicemail: true, unknownPolicy: "hangup" as const };
  const connectUnknown = { leaveVoicemail: false, unknownPolicy: "connect" as const };

  assert.equal(decideAmd("human", hangup), "connect");
  assert.equal(decideAmd("machine_start", hangup), "hangup");
  assert.equal(decideAmd("machine_start", leave), "hangup");
  assert.equal(decideAmd("machine_end_beep", leave), "voicemail_message");
  assert.equal(decideAmd("machine_end_silence", leave), "voicemail_message");
  assert.equal(decideAmd("machine_end_other", leave), "voicemail_message");
  assert.equal(decideAmd("machine_end_beep", hangup), "hangup");
  assert.equal(machineDetectionMode(false), "Enable");
  assert.equal(machineDetectionMode(true), "DetectMessageEnd");
  assert.equal(decideAmd("fax", hangup), "hangup");
  assert.equal(decideAmd("unknown", hangup), "hangup");
  assert.equal(decideAmd(undefined, hangup), "hangup");
  assert.equal(decideAmd("unknown", connectUnknown), "connect");

  assert.equal(decideAsyncAmd("unknown", hangup), "connect");
  assert.equal(decideAsyncAmd(undefined, hangup), "connect");
  assert.equal(decideAsyncAmd("human", hangup), "connect");
  assert.equal(decideAsyncAmd("fax", hangup), "hangup");
  assert.equal(decideAsyncAmd("machine_end_other", leave), "voicemail_message");
  assert.equal(decideAsyncAmd("machine_start", leave), "hangup");

  assert.equal(amdTerminal("machine_start", "hangup").outcome, "voicemail");
  assert.equal(amdTerminal("fax", "hangup").status, "failed");
  assert.equal(amdTerminal("unknown", "hangup").status, "canceled");
  assert.equal(amdTerminal("human", "connect").status, null);
});

test("caller ID prefers the verified business number and can fall back", () => {
  const verified = selectCallerId({
    verified: "+17135550000",
    fallback: "+1 (713) 555-1111",
    requireVerified: false,
  });
  assert.equal(verified.ok, true);
  if (verified.ok) {
    assert.equal(verified.choice.from, "+17135550000");
    assert.equal(verified.choice.source, "verified");
    assert.equal(verified.choice.fallbackFrom, "+17135551111");
  }

  const onlyFallback = selectCallerId({ verified: "", fallback: "+17135551111", requireVerified: false });
  assert.equal(onlyFallback.ok, true);
  if (onlyFallback.ok) assert.equal(onlyFallback.choice.source, "fallback");

  const required = selectCallerId({ verified: "", fallback: "+17135551111", requireVerified: true });
  assert.equal(required.ok, false);

  const missing = selectCallerId({ verified: "7135550000", fallback: "", requireVerified: false });
  assert.equal(missing.ok, false);

  assert.equal(isUnverifiedCallerIdError({ code: 21210 }), true);
  assert.equal(isUnverifiedCallerIdError({ code: "21210" }), true);
  assert.equal(isUnverifiedCallerIdError({ code: 21211 }), false);
});

test("TwiML hangs up, speaks a message, or connects a signed stream", () => {
  assert.match(hangupTwiml(), /<Hangup\/>/);
  assert.doesNotMatch(hangupTwiml(), /<Stream/);
  const message = streamTwiml({
    url: "wss://calls.example.com/twilio/stream",
    callId: "abc",
    token: "tok",
    resume: "voicemail",
  });
  assert.match(message, /resume/);
  assert.match(message, /voicemail/);
  assert.doesNotMatch(message, /<Say/);
  const stream = streamTwiml({
    url: "wss://calls.example.com/twilio/stream",
    callId: "abc",
    token: `tok"en`,
  });
  assert.match(stream, /url="wss:\/\/calls\.example\.com\/twilio\/stream"/);
  assert.match(stream, /tok&quot;en/);
  assert.equal(streamUrl("https://calls.example.com"), "wss://calls.example.com/twilio/stream");
});

test("no generated TwiML uses Twilio Say", () => {
  const docs = [
    hangupTwiml(),
    streamTwiml({ url: "wss://calls.example.com/twilio/stream", callId: "abc", token: "tok" }),
    streamTwiml({
      url: "wss://calls.example.com/twilio/stream",
      callId: "abc",
      token: "tok",
      resume: "voicemail",
    }),
    dialTwiml({
      callerId: "+17135550000",
      to: "+1832555-0101",
      timeoutSeconds: 20,
      actionUrl: "https://calls.example.com/twilio/transfer-result?callId=abc",
      whisperUrl: "https://calls.example.com/twilio/transfer-whisper?callId=abc",
    }),
    transferEndedTwiml(),
    transferFallbackTwiml({ url: "wss://calls.example.com/twilio/stream", callId: "abc", token: "tok" }),
    whisperTwiml({ url: "wss://calls.example.com/twilio/stream", callId: "abc", token: "tok" }),
  ];
  for (const xml of docs) assert.doesNotMatch(xml, /<Say/i);
});
