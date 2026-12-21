import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {
  calleeTrimDrop,
  createResampleState,
  decimateTo8k,
  createDecimateState,
  downmixChannels,
  mulawEncodeSample,
  mulawFrameLevel,
  mulawFrameSilent,
  muLawToFloat,
  mulawDecodeSample,
  PORTAL_WORKLET_JS,
  portalHearsFrame,
  resampleLinear,
  resampleStream,
} from "../src/portal/audio.js";
import { PORTAL_APP_JS } from "../src/portal/browser-script.js";
import { portalPage } from "../src/portal/page.js";
import { encodeMulaw, noiseSamples, speechSamples, toneSamples } from "../src/voice/beep.js";

interface MixPlayerInstance {
  rings: { size: number }[];
  port: { onmessage: ((event: { data: unknown }) => void) | null };
  process: (inputs: unknown, outputs: Float32Array[][]) => boolean;
}

const RATE = 48000;
const QUANTUM = 128;

/** `onPost` receives what the worklet posts back to the page. */
function loadMixPlayer(onPost?: (data: unknown) => void): MixPlayerInstance {
  const processors: Record<string, new () => MixPlayerInstance> = {};
  class AudioWorkletProcessor {
    port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: (data: unknown) => onPost?.(data),
    };
  }
  vm.runInNewContext(PORTAL_WORKLET_JS, vm.createContext({
    sampleRate: RATE,
    AudioWorkletProcessor,
    registerProcessor(name: string, ctor: new () => MixPlayerInstance) {
      processors[name] = ctor;
    },
    __name: (fn: unknown) => fn,
    Float32Array,
    Uint8Array,
    Math,
  }));
  const Player = processors["mix-player"];
  assert.ok(Player);
  return new Player();
}

function frames20ms(bytes: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += 160) frames.push(bytes.slice(offset, offset + 160));
  return frames;
}

/**
 * Renders `seconds` of 128-sample quanta. Reports the seconds that carried
 * the tone (mu-law silence decodes to 0), its loudest sample, and the largest callee backlog.
 */
function play(
  player: MixPlayerInstance,
  seconds: number,
  beforeQuantum?: (t: number) => void,
): { tone: number; peak: number; maxCalleeLag: number } {
  let tone = 0;
  let peak = 0;
  let maxCalleeLag = 0;
  for (let t = 0; t < seconds; t += QUANTUM / RATE) {
    beforeQuantum?.(t);
    const out = new Float32Array(QUANTUM);
    player.process([], [[out]]);
    let sum = 0;
    for (const sample of out) {
      sum += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
    }
    if (Math.sqrt(sum / QUANTUM) > 0.05) tone += QUANTUM / RATE;
    maxCalleeLag = Math.max(maxCalleeLag, (player.rings[0]?.size ?? 0) / RATE);
  }
  return { tone, peak, maxCalleeLag };
}

/** Feeds callee frames every 20 ms while rendering. Returns when Alex's queue first emptied, in seconds. */
function talkOver(player: MixPlayerInstance, frames: Uint8Array[]): number | null {
  let next = 0;
  let emptiedAt: number | null = null;
  play(player, frames.length * 0.02, (t) => {
    while (next < frames.length && next * 0.02 <= t) {
      player.port.onmessage?.({ data: { ch: 0, mulaw: frames[next] } });
      next += 1;
    }
    if (emptiedAt === null && (player.rings[1]?.size ?? 0) === 0) emptiedAt = t;
  });
  return emptiedAt;
}

interface FakeElement {
  tag: string;
  hidden: boolean;
  textContent: string;
  className: string;
  type: string;
  checked: boolean;
  value: string;
  scrollTop: number;
  scrollHeight: number;
  style: Record<string, string>;
  listeners: Map<string, ((event: unknown) => unknown)[]>;
  addEventListener(type: string, fn: (event: unknown) => unknown): void;
  appendChild(child: FakeElement): FakeElement;
}

function fakeElement(tag: string): FakeElement {
  const listeners = new Map<string, ((event: unknown) => unknown)[]>();
  return {
    tag,
    hidden: false,
    textContent: "",
    className: "",
    type: "",
    checked: false,
    value: "",
    scrollTop: 0,
    scrollHeight: 0,
    style: {},
    listeners,
    addEventListener(type, fn) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    appendChild(child) {
      return child;
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function click(element: FakeElement | undefined): Promise<void> {
  assert.ok(element);
  await Promise.all((element.listeners.get("click") ?? []).map((fn) => fn({})));
  await settle();
}

interface FakeAudio {
  state: string;
  resumeCalls: number;
  resumeError: Error | null;
  onstatechange: (() => void) | null;
}

interface ListeningPage {
  player: MixPlayerInstance;
  audio: FakeAudio;
  sent: string[];
  micRequests: unknown[];
  element(id: string): FakeElement;
  /** Sets document.visibilityState and fires visibilitychange. */
  visibility(state: "visible" | "hidden"): Promise<void>;
  click(id: string): Promise<void>;
  serverJson(message: unknown): Promise<void>;
  serverAudio(channel: 0 | 1 | 2, frames: Uint8Array[]): void;
  /** A frame the mic worklet posts to the page. */
  micFrame(bytes: Uint8Array): void;
  /** The audio graph as the page built it: each context, mic source, and node connection, with its context. */
  graph: { op: string; context: unknown }[];
  /** Every element the page created. */
  created: FakeElement[];
}

/**
 * Runs the real page script against a fake DOM, socket, and audio graph whose
 * "mix-player" node is the real MixPlayer. Resolves once call-1 is being heard.
 */
async function openListeningPage(): Promise<ListeningPage> {
  const elements = new Map<string, FakeElement>();
  const created: FakeElement[] = [];
  const sent: string[] = [];
  const micRequests: unknown[] = [];
  const graph: { op: string; context: unknown }[] = [];
  const documentListeners = new Map<string, (() => void)[]>();
  const fakeDocument = {
    visibilityState: "visible",
    getElementById: (id: string) => byId(id),
    createElement(tag: string) {
      const element = fakeElement(tag);
      created.push(element);
      return element;
    },
    addEventListener(type: string, fn: () => void) {
      documentListeners.set(type, [...(documentListeners.get(type) ?? []), fn]);
    },
  };
  const live: {
    socket: FakeSocket | null;
    player: MixPlayerInstance | null;
    audio: FakeAudioContext | null;
    mic: FakeWorkletNode | null;
  } = {
    socket: null,
    player: null,
    audio: null,
    mic: null,
  };
  class FakeSocket {
    readyState = 0;
    binaryType = "";
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor() {
      live.socket = this;
    }
    send(data: unknown) {
      if (typeof data === "string") sent.push(data);
    }
    close() {}
  }
  class FakeAudioContext implements FakeAudio {
    state = "running";
    resumeCalls = 0;
    resumeError: Error | null = null;
    onstatechange: (() => void) | null = null;
    destination = {};
    audioWorklet = { addModule: async () => {} };
    constructor() {
      live.audio = this;
      graph.push({ op: "context", context: this });
    }
    async resume() {
      this.resumeCalls += 1;
      if (this.resumeError) throw this.resumeError;
      if (this.state === "running") return;
      this.state = "running";
      this.onstatechange?.();
    }
    createMediaStreamSource() {
      graph.push({ op: "mic", context: this });
      return { connect() {}, disconnect() {} };
    }
    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} };
    }
  }
  class FakeWorkletNode {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (data: unknown) => void } = {
      onmessage: null,
      postMessage() {},
    };
    constructor(
      private readonly audio: FakeAudioContext,
      private readonly name: string,
    ) {
      if (name === "mic-capture") live.mic = this;
      if (name !== "mix-player") return;
      const player = loadMixPlayer((data) => this.port.onmessage?.({ data }));
      live.player = player;
      this.port.postMessage = (data) => player.port.onmessage?.({ data });
    }
    connect(target: unknown) {
      graph.push({ op: `${this.name} -> ${target === this.audio.destination ? "destination" : "node"}`, context: this.audio });
    }
    disconnect() {}
  }
  const track = { stop() {}, getSettings: () => ({ echoCancellation: false }) };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const byId = (id: string): FakeElement => {
    let element = elements.get(id);
    if (!element) {
      element = fakeElement("div");
      elements.set(id, element);
    }
    return element;
  };
  vm.runInContext(PORTAL_APP_JS, vm.createContext({
    document: fakeDocument,
    window: {},
    location: { protocol: "https:", host: "portal.example.com" },
    navigator: {
      mediaDevices: {
        getUserMedia: async (constraints: unknown) => {
          micRequests.push(JSON.parse(JSON.stringify(constraints)));
          return stream;
        },
      },
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ csrf: "csrf-token" }) }),
    WebSocket: FakeSocket,
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeWorkletNode,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    __name: (fn: unknown) => fn,
    Uint8Array,
  }));
  await settle();
  const socket = live.socket;
  assert.ok(socket, "the page opened its socket");
  socket.readyState = 1;
  socket.onopen?.();
  const deliver = (data: unknown) => socket.onmessage?.({ data });
  deliver(JSON.stringify({
    type: "calls",
    calls: [{ id: "call-1", recipient: "Kevin", phone: "+17135550100", type: "personal", voice: "eve", status: "in_progress", elapsedSeconds: 4 }],
  }));
  await click(created.find((element) => element.tag === "button" && element.textContent === "Open"));
  await click(byId("listen"));
  deliver(JSON.stringify({ type: "listening", callId: "call-1" }));
  const player = live.player;
  assert.ok(player, "Listen started the mix player");
  assert.ok(live.audio, "Listen made an audio context");
  return {
    player,
    audio: live.audio,
    sent,
    micRequests,
    element: byId,
    async visibility(state) {
      fakeDocument.visibilityState = state;
      for (const fn of documentListeners.get("visibilitychange") ?? []) fn();
      await settle();
    },
    click: (id) => click(byId(id)),
    async serverJson(message) {
      deliver(JSON.stringify(message));
      await settle();
    },
    serverAudio(channel, frames) {
      for (const frame of frames) {
        const data = new Uint8Array(frame.length + 1);
        data[0] = channel;
        data.set(frame, 1);
        deliver(data.buffer);
      }
    },
    micFrame(bytes) {
      assert.ok(live.mic, "the mic worklet is running");
      live.mic.port.onmessage?.({ data: bytes.slice().buffer });
    },
    graph,
    created,
  };
}

test("mu-law encode and decode round-trip within a sample step", () => {
  for (const sample of [0, 80, 400, 1000, 8000, -80, -400, -1000, -8000]) {
    const encoded = mulawEncodeSample(sample);
    const decoded = mulawDecodeSample(encoded);
    assert.equal(mulawEncodeSample(decoded), encoded);
    assert.ok(Math.abs(decoded - sample) <= 256, `${sample} decoded to ${decoded}`);
  }
  const bytes = Uint8Array.from([0, 127, 128, 255]);
  const floats = muLawToFloat(bytes);
  assert.equal(floats.length, 4);
  assert.ok(floats[0]! >= -1 && floats[0]! <= 1);
});

test("resample expands 8 kHz frames to 48 kHz and leaves a matching rate alone", () => {
  const input = new Float32Array(80);
  for (let i = 0; i < input.length; i += 1) input[i] = i / 80;
  const expanded = resampleLinear(input, 8000, 48000);
  assert.equal(expanded.length, 480);
  assert.equal(expanded[0], input[0]);
  const same = resampleLinear(input, 8000, 8000);
  assert.equal(same.length, input.length);
  assert.equal(same[10], input[10]);
  assert.equal(resampleLinear(new Float32Array(), 8000, 48000).length, 0);
});

test("the streaming resampler matches one continuous pass across frame boundaries", () => {
  for (const toRate of [48000, 44100]) {
    const input = new Float32Array(1600);
    for (let i = 0; i < input.length; i += 1) input[i] = Math.sin((2 * Math.PI * 1000 * i) / 8000);
    const whole = resampleLinear(input, 8000, toRate);
    const state = createResampleState();
    const parts: number[] = [];
    for (let offset = 0; offset < input.length; offset += 160) {
      const block = resampleStream(state, input.subarray(offset, offset + 160), 8000, toRate);
      for (const sample of block) parts.push(sample);
    }
    const compared = Math.min(parts.length, whole.length);
    let maxGap = 0;
    for (let i = 0; i < compared; i += 1) maxGap = Math.max(maxGap, Math.abs((parts[i] ?? 0) - (whole[i] ?? 0)));
    assert.ok(maxGap < 0.02, `${toRate} gap ${maxGap}`);
    for (const at of [959, 1919, 2879]) {
      if (at >= compared) continue;
      assert.ok(Math.abs((parts[at] ?? 0) - (whole[at] ?? 0)) < 0.02, `${toRate} boundary ${at}`);
    }
    assert.ok(Math.abs(parts.length - whole.length) < 128, `${toRate} length ${parts.length} vs ${whole.length}`);
  }
  const timed = createResampleState();
  let produced = 0;
  const frame = new Float32Array(160);
  for (let i = 0; i < 50; i += 1) produced += resampleStream(timed, frame, 8000, 48000).length;
  assert.ok(Math.abs(produced - 48000) < 128, `duration ${produced}`);
});

test("during a takeover the callee plays and Alex does not, and the page has no headphones switch", async () => {
  // Holding the call: the callee and the clip alone. Not holding: the callee and the assistant's channel, with the clip in it.
  assert.equal(portalHearsFrame(true, 0), true);
  assert.equal(portalHearsFrame(true, 1), false);
  assert.equal(portalHearsFrame(true, 2), true);
  assert.equal(portalHearsFrame(false, 0), true);
  assert.equal(portalHearsFrame(false, 1), true);
  assert.equal(portalHearsFrame(false, 2), false);
  const html = portalPage();
  assert.equal(html.includes('id="hear-call"'), false);
  assert.doesNotMatch(html, /Play the call in my ears/);
  const page = await openListeningPage();
  await page.click("takeover");
  await page.serverJson({ type: "takeover", ok: true, callId: "call-1" });
  page.serverAudio(0, frames20ms(encodeMulaw(toneSamples(440, 1000))));
  page.serverAudio(1, frames20ms(encodeMulaw(toneSamples(440, 1000))));
  assert.equal(page.player.rings[1]?.size, 0, "Alex's channel stays off");
  const played = play(page.player, 1.5);
  assert.ok(Math.abs(played.tone - 1) < 0.05, `the callee played ${played.tone.toFixed(3)} s of 1 s`);
});

test("while the owner holds the call, the page plays the clip from channel 2 through the node and audio context that play the callee and take the mic", async () => {
  const page = await openListeningPage();
  const clip = frames20ms(encodeMulaw(toneSamples(440, 1000)));
  page.serverAudio(2, clip);
  assert.equal(page.player.rings[2]?.size, 0, "a page that does not hold the call hears the clip on channel 1");
  await page.click("takeover");
  await page.serverJson({ type: "takeover", ok: true, callId: "call-1" });
  page.serverAudio(1, clip);
  page.serverAudio(2, clip);
  assert.equal(page.player.rings[1]?.size, 0, "channel 1 stays off");
  const played = play(page.player, 1.5);
  assert.ok(Math.abs(played.tone - 1) < 0.05, `the clip played ${played.tone.toFixed(3)} s of 1 s`);
  // One audio context: the mic is taken in it, and the node that plays the callee and the clip goes to its output, so
  // echo cancellation hears the clip the way it hears the callee. No other element plays it.
  assert.equal(new Set(page.graph.map((entry) => entry.context)).size, 1);
  assert.deepEqual(
    page.graph.map((entry) => entry.op).filter((op) => op === "context" || op === "mic" || op === "mix-player -> destination"),
    ["context", "mix-player -> destination", "mic"],
  );
  assert.equal(page.created.some((element) => element.tag === "audio"), false);
});

test("when the owner hands back, the clip the page has queued plays on from the assistant's channel, once and with no gap", async () => {
  const page = await openListeningPage();
  await page.click("takeover");
  await page.serverJson({ type: "takeover", ok: true, callId: "call-1" });
  const clip = frames20ms(encodeMulaw(toneSamples(440, 1000)));
  // While the owner holds the call, its first 300 ms comes alone on channel 2, and in the mix on channel 1, which this page drops.
  page.serverAudio(1, clip.slice(0, 15));
  page.serverAudio(2, clip.slice(0, 15));
  const held = play(page.player, 0.1);
  await page.serverJson({ type: "handback", ok: true, callId: "call-1", reason: "owner" });
  // The rest comes on channel 1 only.
  page.serverAudio(1, clip.slice(15));
  const after = play(page.player, 1.5);
  const total = held.tone + after.tone;
  assert.ok(Math.abs(total - 1) < 0.03, `played ${total.toFixed(3)} s of the 1 s clip`);
  // toneSamples peaks at 12000, 0.37 of full scale. Two copies at once would reach about twice that.
  assert.ok(after.peak < 0.4, `peak ${after.peak.toFixed(3)}`);
  page.serverAudio(2, clip);
  assert.equal(page.player.rings[2]?.size, 0, "after the handback, channel 2 is dropped");
});

test("the clip a holding page has queued is dropped by Stop sound, a Twilio clear, a resume, and Stop", async () => {
  const page = await openListeningPage();
  await page.click("takeover");
  await page.serverJson({ type: "takeover", ok: true, callId: "call-1" });
  const clip = () => frames20ms(encodeMulaw(toneSamples(440, 1000)));
  // Stop sound: the server tells only this page, once the clip's last frame has gone.
  page.serverAudio(0, frames20ms(encodeMulaw(toneSamples(300, 1000))));
  page.serverAudio(2, clip());
  await page.serverJson({ type: "clip_clear", callId: "call-2" });
  assert.ok((page.player.rings[2]?.size ?? 0) > RATE * 0.9, "another call's clear is ignored");
  await page.serverJson({ type: "clip_clear", callId: "call-1" });
  assert.equal(page.player.rings[2]?.size, 0);
  assert.ok((page.player.rings[0]?.size ?? 0) > RATE * 0.9, "the callee plays on");
  // Each tone peaks at 0.37 of full scale: the callee alone stays under 0.4.
  assert.ok(play(page.player, 0.5).peak < 0.4, "only the callee plays");
  // Twilio dropped what it had queued, the clip with it.
  page.serverAudio(2, clip());
  await page.serverJson({ type: "assistant_clear", callId: "call-1" });
  assert.equal(page.player.rings[2]?.size, 0);
  // The audio stopped and came back: clip audio that piled up meanwhile is as stale as the callee's.
  page.serverAudio(2, clip());
  page.audio.state = "interrupted";
  page.audio.onstatechange?.();
  await settle();
  assert.equal(page.audio.state, "running");
  assert.equal(page.player.rings[2]?.size, 0);
  // Stop ends the listen.
  page.serverAudio(2, clip());
  await page.click("stop");
  assert.equal(page.player.rings[2]?.size, 0);
});

test("Take over asks for the mic with echo cancellation on, and noise suppression and auto gain off", async () => {
  const page = await openListeningPage();
  await page.click("takeover");
  await page.serverJson({ type: "takeover", ok: true, callId: "call-1" });
  assert.deepEqual(page.micRequests, [
    { audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false, channelCount: 1 }, video: false },
  ]);
});

test("the mic downmix keeps a signal that arrives on a later channel", () => {
  const mono = downmixChannels([Float32Array.from([0.5, -0.25])]);
  assert.equal(mono[0], 0.5);
  assert.equal(mono[1], -0.25);
  const rightOnly = downmixChannels([Float32Array.from([0, 0]), Float32Array.from([0.4, -0.2])]);
  assert.ok(Math.abs((rightOnly[0] ?? 0) - 0.2) < 1e-6);
  assert.ok(Math.abs((rightOnly[1] ?? 0) + 0.1) < 1e-6);
  assert.equal(downmixChannels([]).length, 0);
});

test("digital silence is the mic warning, and a spoken frame is not", () => {
  const quiet = new Uint8Array(160).fill(0xff);
  assert.equal(mulawFrameLevel(quiet), 0);
  assert.equal(mulawFrameSilent(quiet), true);
  const loud = new Uint8Array(160).fill(mulawEncodeSample(8000));
  assert.equal(mulawFrameSilent(loud), false);
  assert.ok(mulawFrameLevel(loud) > 0.05);
});

test("the takeover tap starts the mic before it waits, and the graph is pulled", () => {
  const start = PORTAL_APP_JS.indexOf('getElementById("takeover").addEventListener');
  const slice = PORTAL_APP_JS.slice(start, start + 1800);
  const resumeAt = slice.indexOf("audio.resume()");
  const micAt = slice.indexOf("beginMicRequest()");
  const awaitAt = slice.indexOf("await ");
  assert.ok(resumeAt >= 0 && micAt > resumeAt && awaitAt > micAt);
  assert.match(PORTAL_APP_JS, /micGain\.gain\.value = 0/);
  assert.match(PORTAL_APP_JS, /micNode\.connect\(micGain\)/);
  assert.match(PORTAL_APP_JS, /micGain\.connect\(audio\.destination\)/);
  assert.match(PORTAL_WORKLET_JS, /downmixChannels/);
});

test("the callee trim waits for 1.2 s of lag, then drops at most 20 ms a quantum down to 0.4 s", () => {
  // At 48 kHz: 1.2 s is 57600 samples, 0.4 s is 19200, and 20 ms is 960.
  const trim = (backlog: number, trimming: boolean) => calleeTrimDrop(backlog, trimming, 57600, 19200, 960);
  assert.equal(trim(48000, false), 0, "1.0 s of lag is kept");
  assert.equal(trim(57600, false), 0, "1.2 s of lag is kept");
  assert.equal(trim(96000, false), 960, "2 s of lag starts a trim");
  assert.equal(trim(30000, true), 960, "a trim keeps going under the ceiling");
  assert.equal(trim(19680, true), 480, "and stops at 0.4 s");
  assert.equal(trim(19200, true), 0);
  assert.equal(trim(0, true), 0);
});

test("callee frames held up by a 1 s stall all play, and the lag stays under 1.2 s", () => {
  const player = loadMixPlayer();
  const frames = frames20ms(encodeMulaw(toneSamples(440, 4000)));
  // Due every 20 ms and up to 12 ms late. The ones due from 1.0 s to 2.0 s land together at 2.0 s.
  const arrivals = frames.map((_, index) => {
    const due = index * 0.02 + (index % 4) * 0.004;
    return index * 0.02 >= 1 && index * 0.02 < 2 ? 2 : due;
  });
  let next = 0;
  const played = play(player, 6, (t) => {
    while (next < arrivals.length && (arrivals[next] ?? 0) <= t) {
      player.port.onmessage?.({ data: { ch: 0, mulaw: frames[next] } });
      next += 1;
    }
  });
  assert.equal(next, frames.length);
  assert.ok(Math.abs(played.tone - 4) < 0.05, `the callee played ${played.tone.toFixed(3)} s of 4 s`);
  assert.ok(played.maxCalleeLag < 1.2, `callee lag ${played.maxCalleeLag}`);
});

test("a 2 s callee backlog trims gradually to about 0.4 s, never more than 20 ms a quantum", () => {
  const player = loadMixPlayer();
  for (const frame of frames20ms(encodeMulaw(toneSamples(440, 2000)))) {
    player.port.onmessage?.({ data: { ch: 0, mulaw: frame } });
  }
  let size = player.rings[0]?.size ?? 0;
  assert.ok(size > RATE * 1.95, `queued ${size / RATE} s`);
  let largest = 0;
  let trimmedQuanta = 0;
  let afterTrim: number | null = null;
  for (let i = 0; i < RATE / QUANTUM && afterTrim === null; i += 1) {
    player.process([], [[new Float32Array(QUANTUM)]]);
    const after = player.rings[0]?.size ?? 0;
    const dropped = size - after - Math.min(size, QUANTUM);
    largest = Math.max(largest, dropped);
    if (dropped > 0) trimmedQuanta += 1;
    else if (trimmedQuanta > 0) afterTrim = size;
    size = after;
  }
  assert.ok(largest <= RATE * 0.02, `dropped ${largest} samples in one quantum`);
  assert.ok(trimmedQuanta >= 60, `the trim took ${trimmedQuanta} quanta`);
  assert.ok(afterTrim !== null && Math.abs(afterTrim / RATE - 0.4) < 0.01, `left ${afterTrim === null ? "no end" : afterTrim / RATE} s`);
});

test("a 3 s assistant turn sent in one burst plays in full while the callee stalls for 0.6 s", () => {
  const player = loadMixPlayer();
  const turn = frames20ms(encodeMulaw(toneSamples(440, 3000)));
  assert.equal(turn.length, 150);
  const calleeFrame = new Uint8Array(160).fill(0xff);
  // Callee frames every 20 ms. The ones due during a 0.6 s network stall land together.
  const calleeArrivals: number[] = [];
  for (let dueMs = 0; dueMs < 5000; dueMs += 20) {
    calleeArrivals.push((dueMs >= 1000 && dueMs < 1600 ? 1600 : dueMs) / 1000);
  }
  let next = 0;
  let burstSent = false;
  const played = play(player, 5, (t) => {
    while (next < calleeArrivals.length && (calleeArrivals[next] ?? 0) <= t) {
      player.port.onmessage?.({ data: { ch: 0, mulaw: calleeFrame } });
      next += 1;
    }
    if (!burstSent && t >= 0.25) {
      for (const frame of turn) player.port.onmessage?.({ data: { ch: 1, mulaw: frame } });
      burstSent = true;
    }
  });
  assert.equal(next, calleeArrivals.length);
  assert.ok(Math.abs(played.tone - 3) < 0.05, `assistant played ${played.tone.toFixed(3)} s of 3 s`);
  assert.ok(played.maxCalleeLag < 1.2, `callee lag ${played.maxCalleeLag}`);
});

test("an assistant burst with a silent tail still plays the speech before it", () => {
  const player = loadMixPlayer();
  const turn = new Uint8Array(16000).fill(0xff);
  turn.set(encodeMulaw(toneSamples(440, 1500)));
  for (const frame of frames20ms(turn)) player.port.onmessage?.({ data: { ch: 1, mulaw: frame } });
  const played = play(player, 3);
  assert.ok(Math.abs(played.tone - 1.5) < 0.05, `assistant played ${played.tone.toFixed(3)} s of 1.5 s`);
});

test("Stop drops the rest of Alex's queued turn", async () => {
  const page = await openListeningPage();
  page.serverAudio(1, frames20ms(encodeMulaw(toneSamples(440, 3000))));
  assert.ok(play(page.player, 0.5).tone > 0.4, "Alex was playing");
  await page.click("stop");
  assert.equal(page.player.rings[1]?.size, 0);
  assert.equal(play(page.player, 1).tone, 0);
});

test("Stop drops the queued callee audio and its unreported trims, so neither carries into the next listen", async () => {
  const page = await openListeningPage();
  page.serverAudio(0, frames20ms(encodeMulaw(toneSamples(440, 2000))));
  // The trim runs now. Its report would only go out at the 5 s mark.
  play(page.player, 0.5);
  await page.click("stop");
  assert.equal(page.player.rings[0]?.size, 0, "the callee stops with Stop");
  assert.equal(play(page.player, 0.5).tone, 0);
  await page.click("listen");
  await page.serverJson({ type: "listening", callId: "call-1" });
  play(page.player, 5);
  const reports = page.sent.map((message) => JSON.parse(message) as Record<string, unknown>).filter((message) => message.type === "listen_stats");
  assert.deepEqual(reports.at(-1), { type: "listen_stats", callId: "call-1", trimmedMs: 0, clears: 0 });
});

test("Take over plays Alex until the server takes the call, then drops the rest of her turn", async () => {
  const page = await openListeningPage();
  page.serverAudio(1, frames20ms(encodeMulaw(toneSamples(440, 3000))));
  assert.ok(play(page.player, 0.5).tone > 0.4, "Alex was playing");
  await page.click("takeover");
  assert.ok(page.sent.some((message) => JSON.parse(message).type === "takeover"));
  assert.ok(play(page.player, 0.2).tone > 0.15, "the phone still plays her until the server takes the call, so the page does too");
  page.serverAudio(1, frames20ms(encodeMulaw(toneSamples(440, 500))));
  await page.serverJson({ type: "takeover", ok: true, callId: "call-1" });
  assert.equal(page.player.rings[1]?.size, 0);
  assert.equal(play(page.player, 1).tone, 0, "audio that landed before the confirm is dropped too");
});

test("a refused takeover keeps Alex's queued turn", async () => {
  const page = await openListeningPage();
  page.serverAudio(1, frames20ms(encodeMulaw(toneSamples(440, 3000))));
  play(page.player, 0.5);
  await page.click("takeover");
  await page.serverJson({ type: "error", message: "Someone already has this call." });
  assert.ok((page.player.rings[1]?.size ?? 0) > RATE * 2.4, "her last 2.5 s is still queued");
});

test("a second of loud callee audio over Alex leaves her turn queued, and { clear: 1 } drops it", () => {
  const player = loadMixPlayer();
  for (const frame of frames20ms(encodeMulaw(toneSamples(440, 3000)))) {
    player.port.onmessage?.({ data: { ch: 1, mulaw: frame } });
  }
  play(player, 0.5);
  // Twice a normal voice, then line noise: either used to be read as a barge-in.
  const speech = frames20ms(encodeMulaw(Int16Array.from(speechSamples(500), (sample) => sample * 2)));
  const noise = frames20ms(encodeMulaw(noiseSamples(500, 6000)));
  assert.equal(talkOver(player, [...speech, ...noise]), null, "only the server decides that the callee barged in");
  assert.ok((player.rings[1]?.size ?? 0) > RATE * 1.4, "her last 1.5 s is still queued");
  player.port.onmessage?.({ data: { clear: 1 } });
  assert.equal(player.rings[1]?.size, 0);
});

test("the server's barge-in clear drops the rest of Alex's turn, and a clear for another call does not", async () => {
  const page = await openListeningPage();
  page.serverAudio(1, frames20ms(encodeMulaw(toneSamples(440, 3000))));
  assert.ok(play(page.player, 0.5).tone > 0.4, "Alex was playing");
  await page.serverJson({ type: "assistant_clear", callId: "call-2" });
  assert.ok((page.player.rings[1]?.size ?? 0) > RATE * 2, "another call's clear is ignored");
  await page.serverJson({ type: "assistant_clear", callId: "call-1" });
  assert.equal(page.player.rings[1]?.size, 0);
  assert.equal(play(page.player, 1).tone, 0);
});

test("an audio context that iOS interrupts resumes while listening and drops only the stale callee backlog", async () => {
  const page = await openListeningPage();
  // The context stopped rendering, so frames pile up unplayed.
  page.serverAudio(0, frames20ms(encodeMulaw(toneSamples(440, 1000))));
  page.serverAudio(1, frames20ms(encodeMulaw(toneSamples(440, 2000))));
  page.audio.state = "interrupted";
  page.audio.onstatechange?.();
  await settle();
  assert.equal(page.audio.resumeCalls, 1);
  assert.equal(page.audio.state, "running");
  assert.equal(page.player.rings[0]?.size, 0, "the late callee audio is dropped");
  assert.ok((page.player.rings[1]?.size ?? 0) > RATE * 1.9, "Alex's queued words are kept");
  assert.equal(page.element("app-status").textContent, "");
});

test("a refused resume asks the owner to tap Listen, and the tap brings the audio back", async () => {
  const page = await openListeningPage();
  assert.equal(page.element("listen").hidden, true);
  page.audio.resumeError = new Error("NotAllowedError");
  page.audio.state = "suspended";
  page.audio.onstatechange?.();
  await settle();
  assert.equal(page.element("app-status").textContent, "Tap Listen to resume audio.");
  assert.equal(page.element("listen").hidden, false, "Listen is back so it can be tapped");
  assert.equal(page.element("stop").hidden, true);
  page.audio.resumeError = null;
  const before = page.sent.length;
  await page.click("listen");
  assert.equal(page.audio.state, "running");
  assert.equal(page.element("app-status").textContent, "");
  assert.ok(page.sent.slice(before).some((message) => JSON.parse(message).type === "listen"));
  await page.serverJson({ type: "listening", callId: "call-1" });
  assert.equal(page.element("listen").hidden, true);
  assert.equal(page.element("stop").hidden, false);
});

test("coming back to the tab resumes a suspended context, but only while listening", async () => {
  const page = await openListeningPage();
  page.audio.state = "suspended";
  await page.visibility("hidden");
  assert.equal(page.audio.resumeCalls, 0);
  await page.visibility("visible");
  assert.equal(page.audio.resumeCalls, 1);
  assert.equal(page.audio.state, "running");
  await page.click("stop");
  page.audio.state = "suspended";
  page.audio.onstatechange?.();
  await page.visibility("visible");
  assert.equal(page.audio.resumeCalls, 1, "a stopped listen does not wake the audio");
});

test("every 5 s the worklet reports how much callee audio it trimmed or dropped", () => {
  const posted: { trimmedMs?: number }[] = [];
  const player = loadMixPlayer((data) => posted.push(data as { trimmedMs?: number }));
  const send = (ms: number) => {
    for (const frame of frames20ms(encodeMulaw(toneSamples(440, ms)))) player.port.onmessage?.({ data: { ch: 0, mulaw: frame } });
  };
  // 3 s at once overflows the 2 s ring by 1 s. The trim then drops about 1.41 s:
  // 2 s queued, less the 0.4 s it keeps and the ~0.19 s that plays while it trims.
  send(3000);
  play(player, 5);
  // A 1 s backlog the page drops after the audio resumes.
  send(1000);
  player.port.onmessage?.({ data: { clearCallee: 1 } });
  play(player, 5);
  play(player, 5);
  assert.equal(posted.length, 3);
  assert.ok(Math.abs((posted[0]?.trimmedMs ?? 0) - 2410) < 30, `first report ${posted[0]?.trimmedMs} ms`);
  assert.ok(Math.abs((posted[1]?.trimmedMs ?? 0) - 1000) < 5, `second report ${posted[1]?.trimmedMs} ms`);
  assert.equal(posted[2]?.trimmedMs, 0);
});

test("the page reports trimmed callee audio and server clears, and Stop sends the last report before unlisten", async () => {
  const page = await openListeningPage();
  const reports = () => page.sent.map((message) => JSON.parse(message) as Record<string, unknown>);
  page.serverAudio(0, frames20ms(encodeMulaw(toneSamples(440, 2000))));
  play(page.player, 5);
  const first = reports().filter((message) => message.type === "listen_stats");
  assert.equal(first.length, 1);
  assert.equal(first[0]?.callId, "call-1");
  assert.equal(first[0]?.clears, 0);
  assert.ok(Math.abs(Number(first[0]?.trimmedMs) - 1410) < 30, `reported ${first[0]?.trimmedMs} ms`);
  // Each server clear is reported right away, so one just before the call ends still counts.
  await page.serverJson({ type: "assistant_clear", callId: "call-1" });
  await page.serverJson({ type: "assistant_clear", callId: "call-1" });
  await page.serverJson({ type: "assistant_clear", callId: "call-2" });
  assert.deepEqual(reports().slice(-2), [
    { type: "listen_stats", callId: "call-1", trimmedMs: 0, clears: 1 },
    { type: "listen_stats", callId: "call-1", trimmedMs: 0, clears: 1 },
  ]);
  await page.click("stop");
  assert.deepEqual(reports().slice(-2), [
    { type: "listen_stats", callId: "call-1", trimmedMs: 0, clears: 0 },
    { type: "unlisten" },
  ]);
  const before = page.sent.length;
  play(page.player, 5);
  assert.equal(page.sent.length, before, "nothing is reported once the listen stopped");
});

test("the clear that comes with this page's own takeover is not counted as a cut", async () => {
  const page = await openListeningPage();
  await page.click("takeover");
  await page.serverJson({ type: "assistant_clear", callId: "call-1" });
  await page.serverJson({ type: "takeover", ok: true, callId: "call-1" });
  await page.click("stop");
  const reports = page.sent.map((message) => JSON.parse(message) as Record<string, unknown>).filter((message) => message.type === "listen_stats");
  assert.deepEqual(reports, [{ type: "listen_stats", callId: "call-1", trimmedMs: 0, clears: 0 }]);
});

test("the mic decimator keeps 8 kHz across blocks and does not jump at the edges", () => {
  for (const rate of [48000, 44100]) {
    const input = new Float32Array(rate);
    for (let i = 0; i < input.length; i += 1) input[i] = Math.sin((2 * Math.PI * 1000 * i) / rate);
    const whole = decimateTo8k(createDecimateState(), input, rate);
    const blocked = createDecimateState();
    const parts: number[] = [];
    for (let offset = 0; offset < input.length; offset += 128) {
      const block = decimateTo8k(blocked, input.subarray(offset, offset + 128), rate);
      for (const sample of block) parts.push(sample);
    }
    assert.ok(Math.abs(parts.length - 8000) <= 1, `${rate} produced ${parts.length}`);
    assert.ok(Math.abs(whole.length - 8000) <= 1);
    const compared = Math.min(parts.length, whole.length);
    let maxGap = 0;
    for (let i = 0; i < compared; i += 1) maxGap = Math.max(maxGap, Math.abs((parts[i] ?? 0) - (whole[i] ?? 0)));
    assert.ok(maxGap < 0.05, `${rate} block gap ${maxGap}`);
  }
});

interface MicCaptureInstance {
  process: (inputs: Float32Array[][]) => boolean;
}

/** Runs the owner's mic through the worklet in 128-sample quanta at 48 kHz. Returns the 8 kHz samples the server gets, decoded. */
function captureMic(input: Float32Array): number[] {
  const posted: Uint8Array[] = [];
  const processors: Record<string, new () => MicCaptureInstance> = {};
  class AudioWorkletProcessor {
    port = {
      onmessage: null as ((event: { data: unknown }) => void) | null,
      postMessage: (data: unknown) => posted.push(new Uint8Array(data as ArrayBuffer)),
    };
  }
  vm.runInNewContext(PORTAL_WORKLET_JS, vm.createContext({
    sampleRate: RATE,
    AudioWorkletProcessor,
    registerProcessor(name: string, ctor: new () => MicCaptureInstance) {
      processors[name] = ctor;
    },
    __name: (fn: unknown) => fn,
    Float32Array,
    Uint8Array,
    Math,
  }));
  const Mic = processors["mic-capture"];
  assert.ok(Mic);
  const mic = new Mic();
  for (let offset = 0; offset < input.length; offset += QUANTUM) mic.process([[input.subarray(offset, offset + QUANTUM)]]);
  const out: number[] = [];
  for (const frame of posted) for (const byte of frame) out.push(mulawDecodeSample(byte));
  return out;
}

function sine48k(seconds: number, amplitude: number): Float32Array {
  const samples = new Float32Array(Math.round(RATE * seconds));
  for (let i = 0; i < samples.length; i += 1) samples[i] = amplitude * Math.sin((2 * Math.PI * 1000 * i) / RATE);
  return samples;
}

function peakOf(samples: number[]): number {
  return samples.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0);
}

test("the mic meter reads the owner's voice as it did before the 6 dB headroom", async () => {
  const page = await openListeningPage();
  await page.click("takeover");
  await page.serverJson({ type: "takeover", ok: true, callId: "call-1" });
  // Sent at the headroom level: every sample at 1638, which decodes to 1628, about 0.0497 of full scale.
  page.micFrame(new Uint8Array(160).fill(mulawEncodeSample(1638)));
  // The meter shows level x 500 of the mic before the headroom: 0.0497 / 0.5 x 500, about 50%.
  assert.equal(page.element("mic-level").style.width, "50%");
});

test("The owner's mic keeps about 6 dB of headroom and a soft limit, so even a hot mic never reaches the mu-law clamp", () => {
  // Call c533391a: the owner's mic hit the clamp, about 0 dBFS, while Bob peaked near -4 to -6 dBFS.
  for (const amplitude of [1, 4]) {
    const out = captureMic(sine48k(1, amplitude));
    assert.ok(out.length >= 7_800, `${amplitude}: ${out.length} samples`);
    const peakDbfs = 20 * Math.log10(peakOf(out) / 32768);
    assert.ok(peakDbfs <= -5, `${amplitude}: peak ${peakDbfs.toFixed(2)} dBFS`);
    assert.ok(peakDbfs > -8, `${amplitude}: still near Bob's level, peak ${peakDbfs.toFixed(2)} dBFS`);
    // 32124 is what the encoder's clamp decodes to.
    assert.equal(out.some((sample) => Math.abs(sample) >= 32124), false, `${amplitude}: a sample at the clamp`);
  }
  // A voice at -6 dBFS is only turned down, not squashed by the limit: about 6 dB lower,
  // less about 0.6 dB the 8 kHz decimator takes off a 1 kHz tone.
  const voiceDbfs = 20 * Math.log10(peakOf(captureMic(sine48k(1, 0.5))) / 32768);
  assert.ok(voiceDbfs > -13.5 && voiceDbfs < -11.5, `peak ${voiceDbfs.toFixed(2)} dBFS`);
});

test("a burst of the owner's speech after digital silence fades in, and fades out before the silence, over about 5 ms", () => {
  // Digital silence, then a loud tone that starts and stops at its peak, then digital silence: the gated
  // bursts from call c533391a, which clicked at both edges.
  const input = new Float32Array(Math.round(RATE * 0.4));
  const start = Math.round(RATE * 0.1);
  const end = Math.round(RATE * 0.3);
  for (let i = start; i < end; i += 1) input[i] = Math.cos((2 * Math.PI * 1000 * (i - start)) / RATE);
  const out = captureMic(input);
  const first = out.findIndex((sample) => sample !== 0);
  let last = out.length - 1;
  while (last >= 0 && out[last] === 0) last -= 1;
  assert.ok(first > 700 && last > first + 1_000, `burst at ${first}..${last}`);
  const peak = peakOf(out);
  // 5 ms at 8 kHz.
  const fade = 40;
  for (let k = 0; k < fade; k += 1) {
    assert.ok(Math.abs(out[first + k] ?? 0) <= (peak * (k + 2)) / fade, `fade-in sample ${k}: ${out[first + k]} of ${peak}`);
    assert.ok(Math.abs(out[last - k] ?? 0) <= (peak * (k + 2)) / fade, `fade-out sample ${k}: ${out[last - k]} of ${peak}`);
  }
  assert.ok(peakOf(out.slice(first + fade, first + fade + 16)) > peak * 0.5, "full level after the fade-in");
  assert.ok(peakOf(out.slice(last - fade - 16, last - fade)) > peak * 0.5, "full level before the fade-out");
});
