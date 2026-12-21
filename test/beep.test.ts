import assert from "node:assert/strict";
import test, { mock } from "node:test";
import {
  encodeMulaw,
  InboundBeepDetector,
  isIsolatedVmBeep,
  noiseSamples,
  speechSamples,
  toneSamples,
  type AudioFrame,
  type BeepHit,
} from "../src/voice/beep.js";
import { ECHO_RMS_FLOOR, SPEECH_PEAK_MEAN_MIN } from "../src/voice/echo-guard.js";
import { VoicemailStartGate } from "../src/voice/vm-start.js";
import {
  AMD_DETECTION_TIMEOUT_SECONDS,
  AMD_SPEECH_END_THRESHOLD_MS,
  AMD_SPEECH_THRESHOLD_MS,
} from "../src/calls/amd.js";
import { DURATION_DEFAULT_SECONDS, DURATION_MAX_SECONDS } from "../src/calls/personal.js";
import { forgetMailbox, humanWasHeard, markHumanHeard, resetMailboxes, signalMailbox } from "../src/voice/mailbox.js";
import { VoiceSession, type JsonSocket } from "../src/voice/session.js";
import { streamMaxSeconds } from "../src/voice/media-stream.js";
import { WRAP_UP_BEFORE_LIMIT_MS } from "../src/voice/protocol.js";
import { fakeTelephony, harness, listen, quietLog, testAgent } from "./helpers.js";

const agent = testAgent();

function beepsFrom(samples: Int16Array): { startMs: number; hz: number; durationMs: number }[] {
  const detector = new InboundBeepDetector();
  const found = detector.pushMulaw(encodeMulaw(samples)).flatMap((frame) => (frame.beep ? [frame.beep] : []));
  const tail = detector.pushMulaw(encodeMulaw(new Int16Array(160)));
  for (const frame of tail) if (frame.beep) found.push(frame.beep);
  return found;
}

test("a 440 Hz 140 ms tone is a beep, and speech and noise are not", () => {
  const tone = beepsFrom(toneSamples(440, 140));
  assert.equal(tone.length, 1);
  assert.equal(tone[0]?.hz, 440);
  assert.ok((tone[0]?.durationMs ?? 0) >= 100);
  assert.ok((tone[0]?.durationMs ?? 0) <= 160);
  assert.equal(beepsFrom(toneSamples(440, 60)).length, 0);
  assert.equal(beepsFrom(toneSamples(200, 300)).length, 0);
  assert.equal(beepsFrom(speechSamples(800)).length, 0);
  assert.equal(beepsFrom(noiseSamples(800)).length, 0);
});

/** Every frame the detector reads from these samples, and the beeps among them. */
function framesOf(samples: Int16Array): { frames: AudioFrame[]; beeps: BeepHit[] } {
  const frames = new InboundBeepDetector().pushMulaw(encodeMulaw(samples));
  return { frames, beeps: frames.flatMap((frame) => (frame.beep ? [frame.beep] : [])) };
}

const quietMs = (ms: number) => new Int16Array(Math.round((8000 * ms) / 1000));

test("a voicemail beep after a screener is one steady tone with quiet before it and no other tone within 2 seconds", () => {
  const lone = framesOf(concat(quietMs(1_000), toneSamples(1000, 500), quietMs(2_000)));
  assert.equal(lone.beeps.length, 1);
  assert.equal(lone.beeps[0].hz, 1000);
  assert.equal(isIsolatedVmBeep(lone.frames, lone.beeps[0]), true);
  // It is judged only once the 2 s after it have been heard.
  assert.equal(isIsolatedVmBeep(lone.frames.slice(0, -10), lone.beeps[0]), false);
  // A real beep starts and ends partway into a 20 ms frame.
  const offGrid = framesOf(concat(quietMs(1_010), toneSamples(1000, 505), quietMs(2_000)));
  assert.equal(offGrid.beeps.length, 1);
  assert.equal(isIsolatedVmBeep(offGrid.frames, offGrid.beeps[0]), true);
  const notBeeps: [string, Int16Array][] = [
    ["too short", concat(quietMs(1_000), toneSamples(1000, 200), quietMs(2_000))],
    ["too long", concat(quietMs(1_000), toneSamples(1000, 1_500), quietMs(2_000))],
    ["too high", concat(quietMs(1_000), toneSamples(1400, 500), quietMs(2_000))],
    ["sliding more than 25 Hz", concat(quietMs(1_000), toneSamples(1000, 200), toneSamples(1040, 200), toneSamples(1060, 200), quietMs(2_000))],
    ["speech right before it", concat(speechSamples(1_000), toneSamples(1000, 500), quietMs(2_000))],
  ];
  for (const [name, samples] of notBeeps) {
    const heard = framesOf(samples);
    assert.equal(heard.beeps.length, 1, name);
    assert.equal(isIsolatedVmBeep(heard.frames, heard.beeps[0]), false, name);
  }
});

test("a hold melody note or a run of chimes is not a voicemail beep, but a note from a hold that ended does not count", () => {
  // A 392 Hz note with a 494 Hz note 250 ms after it, as in iOS Live Screening's hold melody.
  const melody = framesOf(concat(quietMs(1_000), toneSamples(392, 500), quietMs(250), toneSamples(494, 500), quietMs(2_000)));
  assert.equal(melody.beeps.length, 2);
  for (const beep of melody.beeps) assert.equal(isIsolatedVmBeep(melody.frames, beep), false, `${beep.hz} Hz`);
  const chime = () => concat(toneSamples(880, 300), quietMs(400));
  const chimes = framesOf(concat(quietMs(1_000), chime(), chime(), chime(), quietMs(2_000)));
  assert.equal(chimes.beeps.length, 3);
  for (const beep of chimes.beeps) assert.equal(isIsolatedVmBeep(chimes.frames, beep), false, `chime at ${beep.startMs} ms`);
  // The last note of a hold, then the 1.5 s of quiet that ended it, then a real beep.
  const afterHold = framesOf(concat(toneSamples(587, 260), quietMs(1_500), toneSamples(1000, 500), quietMs(2_000)));
  const real = afterHold.beeps.find((beep) => beep.hz === 1000)!;
  assert.equal(isIsolatedVmBeep(afterHold.frames, real), false);
  assert.equal(isIsolatedVmBeep(afterHold.frames, real, 1_760), true);
});

test("voicemail waits for the second beep and the quiet gap, not for AMD", () => {
  const gate = new VoicemailStartGate();
  assert.equal(gate.push(0, "speech", null), null);
  assert.equal(gate.push(19560, "tone", null), null);
  assert.equal(gate.push(19700, "quiet", { startMs: 19560, hz: 440, durationMs: 140 }), null);
  assert.equal(gate.push(24900, "speech", null), null);
  assert.equal(gate.noteAmd(28500), null);
  assert.equal(gate.push(35100, "speech", null), null);
  assert.equal(gate.push(35420, "tone", null), null);
  assert.equal(gate.push(35560, "quiet", { startMs: 35420, hz: 440, durationMs: 140 }), null);
  assert.equal(gate.push(36740, "quiet", null), "after_beep_silence");

  const preAmdQuiet = new VoicemailStartGate();
  for (let t = 0; t < 3000; t += 20) assert.equal(preAmdQuiet.push(t, "quiet", null), null);
  assert.equal(preAmdQuiet.noteAmd(3000), null);
  assert.equal(preAmdQuiet.push(5760, "quiet", null), null);
  assert.equal(preAmdQuiet.push(5780, "quiet", null), "silence_no_beep");

  const beepThenAmd = new VoicemailStartGate();
  beepThenAmd.push(0, "tone", null);
  beepThenAmd.push(140, "quiet", { startMs: 0, hz: 440, durationMs: 140 });
  assert.equal(beepThenAmd.noteAmd(1140), null);
  assert.equal(beepThenAmd.push(1700, "quiet", null), null);
  assert.equal(beepThenAmd.push(1740, "quiet", null), "after_beep_silence");

  const noBeep = new VoicemailStartGate();
  assert.equal(noBeep.noteAmd(0), null);
  assert.equal(noBeep.push(0, "quiet", null), null);
  assert.equal(noBeep.push(2760, "quiet", null), null);
  assert.equal(noBeep.push(2780, "quiet", null), "silence_no_beep");

  const capped = new VoicemailStartGate();
  assert.equal(capped.noteAmd(1000), null);
  assert.equal(capped.push(12999, "speech", null), null);
  assert.equal(capped.push(13000, "speech", null), "max_wait");

  const reset = new VoicemailStartGate();
  assert.equal(reset.noteAmd(0), null);
  reset.push(0, "tone", null);
  reset.push(140, "quiet", { startMs: 0, hz: 440, durationMs: 140 });
  assert.equal(reset.push(600, "quiet", null), null);
  assert.equal(reset.push(700, "speech", null), null);
  assert.equal(reset.push(800, "quiet", null), null);
  assert.equal(reset.push(1980, "quiet", null), "after_beep_silence");
});

test("the live stream stays quiet through AMD and speaks after beep 2", () => {
  const events: { type: string; detail: string }[] = [];
  let opened = 0;
  const xai: JsonSocket = {
    send() {},
    close() {},
    on() {},
  };
  const session = new VoiceSession({
    callId: "two-beep",
    lead: { name: "Courtney", notes: null },
    agent,
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => {
      opened += 1;
      return xai;
    },
    maxCallSeconds: 120,
    mode: "listen",
    mailbox: { liveAgent: agent, voicemailAgent: { ...agent, disclosure: "Please call us back." } },
    log: quietLog(),
    onUserLine: () => {},
    onAssistantLine: () => {},
    onSystemLine: () => {},
    onOptOut: () => {},
    onTool: () => {},
    onHangup: () => {},
    onEvent: (type, detail) => events.push({ type, detail }),
  });
  const silence = (ms: number) => new Int16Array(Math.round((8000 * ms) / 1000));
  const beforeAmd = concat(
    speechSamples(18_100),
    silence(1_460),
    toneSamples(440, 140),
    silence(5_200),
    speechSamples(3_600),
  );
  const throughPrompt = speechSamples(6_600);
  const beep2 = concat(silence(320), toneSamples(440, 140));
  try {
    session.onTwilioMessage(JSON.stringify({ event: "start", start: { streamSid: "MZ" }, streamSid: "MZ" }));
    session.start();
    assert.equal(opened, 1);
    const started = () => events.some((event) => event.type === "vm_start_reason");
    push(session, beforeAmd);
    signalMailbox("two-beep", "voicemail");
    assert.equal(started(), false);
    push(session, throughPrompt);
    assert.equal(started(), false);
    push(session, beep2);
    assert.equal(started(), false);
    push(session, silence(400));
    assert.equal(started(), false);
    push(session, silence(400));
    assert.equal(opened, 1);
    assert.equal(events.filter((event) => event.type === "vm_start_reason").map((event) => event.detail).at(-1), "after_beep_silence");
    const tones = events.filter((event) => event.type === "beep_detected");
    assert.ok(tones.length >= 2);
    assert.match(tones[0]?.detail ?? "", /timeMs=\d+ hz=440 ms=1[0-6]\d/);
    assert.match(tones.at(-1)?.detail ?? "", /hz=440/);
  } finally {
    session.stop("test");
    resetMailboxes();
  }
});

test("leave-message calls listen from answer and Enable calls stay synchronous", async () => {
  const telephony = fakeTelephony();
  const { app, calls, store } = harness({ telephony });
  const server = await listen(app);
  try {
    const spoken = await calls.placePersonal({
      to: "+17135558221",
      recipient: "the host stand",
      goal: "Book a table for two on Friday at 7pm.",
      voicemail_behavior: "leave_message",
      voicemail_message: "Hi, this is the owner's assistant. Please call him back about Friday.",
    });
    assert.equal(spoken.httpStatus, 201);
    assert.equal(telephony.requests.at(-1)?.machineDetection, "DetectMessageEnd");
    assert.equal(telephony.requests.at(-1)?.asyncAmd, true);
    assert.equal(telephony.requests.at(-1)?.asyncAmdStatusCallback, "https://calls.example.com/twilio/amd");
    const early = calls.voiceTwiml({ callId: spoken.body.id, callSid: spoken.body.twilioCallSid ?? "" });
    assert.match(early, /resume" value="listen"/);
    assert.doesNotMatch(early, /<Say/);
    assert.equal(store.getCall(spoken.body.id)?.status, "in_progress");

    const silent = await calls.placePersonal({
      to: "+17135558222",
      recipient: "the dentist",
      goal: "Move Thursday's cleaning to next Tuesday morning.",
      voicemail_behavior: "end",
    });
    assert.equal(telephony.requests.at(-1)?.machineDetection, "Enable");
    assert.equal(telephony.requests.at(-1)?.asyncAmd, undefined);
    assert.match(calls.voiceTwiml({ callId: silent.body.id, answeredBy: "machine_start" }), /<Hangup\/>/);

    const request = telephony.requests.find((item) => item.asyncAmd);
    assert.equal(request?.machineDetectionTimeout, AMD_DETECTION_TIMEOUT_SECONDS);
    assert.equal(request?.machineDetectionSpeechThreshold, AMD_SPEECH_THRESHOLD_MS);
    assert.equal(request?.machineDetectionSpeechEndThreshold, AMD_SPEECH_END_THRESHOLD_MS);
    assert.ok((request?.machineDetectionTimeout ?? 0) >= 8 && (request?.machineDetectionTimeout ?? 0) <= 10);
  } finally {
    await server.close();
    store.close();
    resetMailboxes();
  }
});

test("async AMD unknown and human stay live, and fax still hangs up", async () => {
  const telephony = fakeTelephony();
  const { calls, store } = harness({ telephony });
  try {
    const unknown = await calls.placePersonal({
      to: "+17135558301",
      recipient: "Kevin",
      goal: "Ask Kevin if Friday dinner still works.",
      voicemail_behavior: "leave_message",
      voicemail_message: "Hi, this is Bob, the owner's assistant. Please call him back.",
    });
    calls.voiceTwiml({ callId: unknown.body.id, callSid: unknown.body.twilioCallSid ?? "" });
    calls.amdStatus({ callSid: unknown.body.twilioCallSid ?? "", answeredBy: "unknown" });
    const unknownRow = store.getCall(unknown.body.id);
    assert.equal(unknownRow?.status, "in_progress");
    assert.equal(unknownRow?.error, null);
    assert.notEqual(unknownRow?.status, "canceled");
    assert.equal(
      store.listEvents(unknown.body.id).some((event) => event.type === "amd" && event.detail === "unknown -> connect"),
      true,
    );

    const human = await calls.placePersonal({
      to: "+17135558302",
      recipient: "Kevin",
      goal: "Ask Kevin if Friday dinner still works.",
      voicemail_behavior: "leave_message",
      voicemail_message: "Hi, this is Bob, the owner's assistant. Please call him back.",
    });
    calls.voiceTwiml({ callId: human.body.id, callSid: human.body.twilioCallSid ?? "" });
    calls.amdStatus({ callSid: human.body.twilioCallSid ?? "", answeredBy: "human" });
    assert.equal(store.getCall(human.body.id)?.status, "in_progress");
    assert.equal(
      store.listEvents(human.body.id).some((event) => event.type === "amd" && event.detail === "human -> connect"),
      true,
    );

    const fax = await calls.placePersonal({
      to: "+17135558303",
      recipient: "Kevin",
      goal: "Ask Kevin if Friday dinner still works.",
      voicemail_behavior: "leave_message",
      voicemail_message: "Hi, this is Bob, the owner's assistant. Please call him back.",
    });
    calls.voiceTwiml({ callId: fax.body.id, callSid: fax.body.twilioCallSid ?? "" });
    calls.amdStatus({ callSid: fax.body.twilioCallSid ?? "", answeredBy: "fax" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store.getCall(fax.body.id)?.status, "failed");
    assert.equal(telephony.hangups.includes(fax.body.twilioCallSid ?? ""), true);
    assert.equal(telephony.hangups.includes(unknown.body.twilioCallSid ?? ""), false);
  } finally {
    store.close();
    resetMailboxes();
  }
});

test("a screening prompt then short hellos starts Alex and ignores a late machine_end", () => {
  const events: { type: string; detail: string }[] = [];
  let opened = 0;
  let mode = "listen";
  const xai: JsonSocket = { send() {}, close() {}, on() {} };
  const session = new VoiceSession({
    callId: "screened",
    lead: { name: "Kevin", notes: null },
    agent,
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => {
      opened += 1;
      return xai;
    },
    maxCallSeconds: 420,
    mode: "listen",
    mailbox: { liveAgent: { ...agent }, voicemailAgent: { ...agent, disclosure: "Please leave a message." } },
    log: quietLog(),
    onUserLine: () => {},
    onAssistantLine: () => {},
    onSystemLine: () => {},
    onOptOut: () => {},
    onTool: () => {},
    onHangup: () => {},
    onEvent: (type, detail) => {
      events.push({ type, detail });
      if (type === "vm_start_reason" && detail === "live_hello") mode = "live";
    },
  });
  const silence = (ms: number) => new Int16Array(Math.round((8000 * ms) / 1000));
  try {
    session.onTwilioMessage(JSON.stringify({ event: "start", start: { streamSid: "MZ" }, streamSid: "MZ" }));
    session.start();
    assert.equal(opened, 1);
    push(session, speechSamples(8_000));
    push(session, silence(2_000));
    assert.equal(events.some((event) => event.detail === "live_hello"), false);
    push(session, speechSamples(450));
    push(session, silence(1_400));
    assert.equal(events.some((event) => event.detail === "live_hello"), false);
    push(session, silence(200));
    assert.equal(opened, 1);
    assert.equal(events.some((event) => event.type === "vm_start_reason" && event.detail === "live_hello"), true);
    push(session, silence(3_000));
    push(session, speechSamples(450));
    push(session, silence(9_000));
    push(session, speechSamples(450));
    signalMailbox("screened", "voicemail");
    assert.equal(opened, 1);
    assert.equal(mode, "live");
    assert.equal(events.some((event) => event.detail === "after_beep_silence" || event.detail === "silence_no_beep"), false);
  } finally {
    session.stop("test");
    resetMailboxes();
  }
});

test("the listen stream honors max_duration_seconds instead of a 120 second cap", () => {
  assert.equal(
    streamMaxSeconds({ resume: "listen", callType: "personal", maxDurationSeconds: 420, leadDefault: 480 }),
    420,
  );
  assert.equal(
    streamMaxSeconds({ resume: "listen", callType: "client_service", maxDurationSeconds: null, leadDefault: 480 }),
    DURATION_DEFAULT_SECONDS,
  );
  assert.equal(streamMaxSeconds({ resume: "voicemail", callType: "personal", maxDurationSeconds: 420, leadDefault: 480 }), 120);
  assert.equal(DURATION_MAX_SECONDS, 1200);
});

test("Alex is asked to say goodbye about 60 seconds before the duration cap", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const sent: Record<string, unknown>[] = [];
  const hangups: string[] = [];
  const xai: JsonSocket = {
    send(data: string) {
      sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    close() {},
    on() {},
  };
  const session = new VoiceSession({
    callId: "wrap",
    lead: { name: "Kevin", notes: null },
    agent,
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => xai,
    maxCallSeconds: 420,
    log: quietLog(),
    onUserLine: () => {},
    onAssistantLine: () => {},
    onSystemLine: () => {},
    onOptOut: () => {},
    onTool: () => {},
    onHangup: (reason) => hangups.push(reason),
  });
  try {
    session.start();
    mock.timers.tick(420_000 - WRAP_UP_BEFORE_LIMIT_MS);
    assert.equal(hangups.length, 0);
    assert.equal(
      sent.some((event) => event.type === "response.create" && JSON.stringify(event).includes("goodbye")),
      true,
    );
    mock.timers.tick(WRAP_UP_BEFORE_LIMIT_MS);
    assert.deepEqual(hangups, ["max_duration"]);
  } finally {
    session.stop("test");
    mock.timers.reset();
  }
});

test("a long business greeting then Hello after machine_end_other stays live", () => {
  const box = listenBox("business-hello");
  const silence = (ms: number) => new Int16Array(Math.round((8000 * ms) / 1000));
  try {
    box.session.onTwilioMessage(JSON.stringify({ event: "start", start: { streamSid: "MZ" }, streamSid: "MZ" }));
    box.session.start();
    assert.equal(box.opened, 1);
    push(box.session, speechSamples(4_000));
    signalMailbox("business-hello", "voicemail");
    assert.equal(box.events.some((event) => event.detail === "live_hello"), false);
    push(box.session, silence(500));
    push(box.session, speechSamples(450));
    push(box.session, silence(1_400));
    assert.equal(box.events.some((event) => event.detail === "live_hello"), false);
    push(box.session, silence(200));
    assert.equal(box.opened, 1);
    assert.equal(box.events.some((event) => event.detail === "live_hello"), true);
    assert.equal(box.events.some((event) => event.detail === "silence_no_beep"), false);
  } finally {
    box.session.stop("test");
    resetMailboxes();
  }
});

test("speech during a no-beep voicemail script barges into the live agent", () => {
  const box = listenBox("barge");
  const silence = (ms: number) => new Int16Array(Math.round((8000 * ms) / 1000));
  try {
    box.session.onTwilioMessage(JSON.stringify({ event: "start", start: { streamSid: "MZ" }, streamSid: "MZ" }));
    box.session.start();
    assert.equal(box.opened, 1);
    signalMailbox("barge", "voicemail");
    push(box.session, silence(2_700));
    assert.equal(box.events.some((event) => event.detail === "silence_no_beep"), false);
    push(box.session, silence(200));
    assert.equal(box.opened, 1);
    assert.equal(box.events.some((event) => event.detail === "silence_no_beep"), true);
    push(box.session, speechSamples(200));
    assert.equal(box.events.some((event) => event.detail === "live_barge_in"), false);
    push(box.session, speechSamples(120));
    assert.equal(box.events.some((event) => event.detail === "live_barge_in"), true);
    assert.equal(box.sent.some((event) => event.type === "response.cancel"), true);
    assert.equal(
      box.sent.some((event) => {
        if (event.type !== "session.update") return false;
        const session = event.session as { turn_detection?: { type?: string } } | undefined;
        return session?.turn_detection?.type === "server_vad";
      }),
      true,
    );
    assert.equal(box.twilio.some((frame) => frame.includes('"event":"clear"')), true);
    assert.doesNotMatch(box.twilio.join("\n"), /<Say/);
  } finally {
    box.session.stop("test");
    resetMailboxes();
  }
});

test("a beep then the voicemail script does not barge in on speech", () => {
  const box = listenBox("beep-script");
  const silence = (ms: number) => new Int16Array(Math.round((8000 * ms) / 1000));
  try {
    box.session.onTwilioMessage(JSON.stringify({ event: "start", start: { streamSid: "MZ" }, streamSid: "MZ" }));
    box.session.start();
    assert.equal(box.opened, 1);
    push(box.session, toneSamples(440, 140));
    push(box.session, silence(100));
    signalMailbox("beep-script", "voicemail");
    push(box.session, silence(400));
    assert.equal(box.events.some((event) => event.detail === "after_beep_silence"), false);
    push(box.session, silence(400));
    assert.equal(box.opened, 1);
    assert.equal(box.events.at(-1)?.detail, "after_beep_silence");
    push(box.session, speechSamples(500));
    assert.equal(box.events.some((event) => event.detail === "live_barge_in"), false);
    assert.equal(box.sent.some((event) => event.type === "response.cancel"), false);
  } finally {
    box.session.stop("test");
    resetMailboxes();
  }
});

test("outbound speech with an inbound echo at -15 dB does not barge in", () => {
  const box = openNoBeep("echo");
  try {
    // Twice a normal level, so the -15 dB echo sits above the 900 floor.
    const eve = scaleSamples(speechSamples(500), 2);
    const echo = scaleSamples(eve, 10 ** (-15 / 20));
    const heard = new InboundBeepDetector().pushMulaw(encodeMulaw(echo));
    const voiced = heard.filter((frame) => frame.kind === "speech" && frame.peakMean >= SPEECH_PEAK_MEAN_MIN);
    assert.ok(voiced.length * 20 >= 300);
    const echoRms = voiced.reduce((sum, frame) => sum + frame.rms, 0) / voiced.length;
    assert.ok(echoRms > ECHO_RMS_FLOOR);
    box.speak(eve);
    push(box.session, echo);
    assert.equal(box.events.some((event) => event.detail === "live_barge_in"), false);
    assert.equal(box.sent.some((event) => event.type === "response.cancel"), false);
  } finally {
    box.session.stop("test");
    resetMailboxes();
  }
});

test("a real callee voice over Alex at normal level barges in", () => {
  const box = openNoBeep("over-eve");
  try {
    const eve = speechSamples(500);
    const callee = speechSamples(400, 140);
    const echo = scaleSamples(eve.subarray(0, callee.length), 10 ** (-15 / 20));
    box.speak(eve);
    push(box.session, mixSamples(callee, echo));
    assert.equal(box.events.some((event) => event.detail === "live_barge_in"), true);
    assert.equal(box.sent.some((event) => event.type === "response.cancel"), true);
    assert.equal(box.twilio.filter((frame) => frame.includes('"event":"clear"')).length, 1);
    assert.equal(box.portalClears, 1, "the portal drops the script the phone dropped");
    assert.doesNotMatch(box.twilio.join("\n"), /<Say/);
  } finally {
    box.session.stop("test");
    resetMailboxes();
  }
});

test("steady line noise during a no-beep script does not barge in", () => {
  const box = openNoBeep("line-noise");
  try {
    box.speak(speechSamples(500));
    push(box.session, noiseSamples(500, 6_000));
    assert.equal(box.events.some((event) => event.detail === "live_barge_in"), false);
    assert.equal(box.sent.some((event) => event.type === "response.cancel"), false);
  } finally {
    box.session.stop("test");
    resetMailboxes();
  }
});

test("finishing a call clears the heard-human mark", () => {
  markHumanHeard("done-call");
  assert.equal(humanWasHeard("done-call"), true);
  forgetMailbox("done-call");
  assert.equal(humanWasHeard("done-call"), false);
  resetMailboxes();
});

function openNoBeep(callId: string): ReturnType<typeof listenBox> {
  const box = listenBox(callId);
  const silence = (ms: number) => new Int16Array(Math.round((8000 * ms) / 1000));
  box.session.onTwilioMessage(JSON.stringify({ event: "start", start: { streamSid: "MZ" }, streamSid: "MZ" }));
  box.session.start();
  signalMailbox(callId, "voicemail");
  push(box.session, silence(2_700));
  push(box.session, silence(200));
  assert.equal(box.opened, 1);
  assert.equal(box.events.some((event) => event.detail === "silence_no_beep"), true);
  return box;
}

function scaleSamples(samples: Int16Array, gain: number): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    out[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i] * gain)));
  }
  return out;
}

function mixSamples(left: Int16Array, right: Int16Array): Int16Array {
  const count = Math.min(left.length, right.length);
  const out = new Int16Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = Math.max(-32768, Math.min(32767, left[i] + right[i]));
  }
  return out;
}

function listenBox(callId: string): {
  session: VoiceSession;
  events: { type: string; detail: string }[];
  sent: Record<string, unknown>[];
  twilio: string[];
  opened: number;
  portalClears: number;
  speak: (samples: Int16Array) => void;
} {
  const events: { type: string; detail: string }[] = [];
  const sent: Record<string, unknown>[] = [];
  const twilio: string[] = [];
  let onMessage: ((data: unknown) => void) | undefined;
  const box = {
    session: null as unknown as VoiceSession,
    events,
    sent,
    twilio,
    opened: 0,
    portalClears: 0,
    speak(samples: Int16Array) {
      if (!onMessage) throw new Error("xAI socket is not listening");
      const payload = Buffer.from(encodeMulaw(samples)).toString("base64");
      onMessage(JSON.stringify({ type: "response.output_audio.delta", delta: payload }));
    },
  };
  const xai: JsonSocket = {
    send(data: string) {
      sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    close() {},
    on(event, listener) {
      if (event === "message") onMessage = listener;
    },
  };
  box.session = new VoiceSession({
    callId,
    lead: { name: "Kevin", notes: null },
    agent,
    xaiBaseUrl: "wss://api.x.ai/v1/realtime",
    openXai: () => {
      box.opened += 1;
      return xai;
    },
    maxCallSeconds: 300,
    mode: "listen",
    mailbox: { liveAgent: agent, voicemailAgent: { ...agent, disclosure: "Please call us back." } },
    log: quietLog(),
    onUserLine: () => {},
    onAssistantLine: () => {},
    onSystemLine: () => {},
    onOptOut: () => {},
    onTool: () => {},
    onHangup: () => {},
    onEvent: (type, detail) => events.push({ type, detail }),
    onAssistantClear: () => {
      box.portalClears += 1;
    },
  });
  box.session.twilioSend = (payload) => twilio.push(payload);
  return box;
}

function concat(...parts: Int16Array[]): Int16Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Int16Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function push(session: VoiceSession, samples: Int16Array): void {
  const payload = Buffer.from(encodeMulaw(samples)).toString("base64");
  session.onTwilioMessage(JSON.stringify({ event: "media", media: { track: "inbound", payload } }));
}
