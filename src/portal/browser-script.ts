import { MIC_HEADROOM, MIC_SILENCE_MS, MIC_SILENCE_RMS, mulawFrameLevel, mulawFrameSilent, portalHearsFrame } from "./audio.js";

export const PORTAL_APP_JS = `const MIC_SILENCE_MS = ${MIC_SILENCE_MS};
const MIC_SILENCE_RMS = ${MIC_SILENCE_RMS};
const MIC_HEADROOM = ${MIC_HEADROOM};
const mulawFrameLevel = ${mulawFrameLevel.toString()};
const mulawFrameSilent = ${mulawFrameSilent.toString()};
const portalHearsFrame = ${portalHearsFrame.toString()};
const login = document.getElementById("login");
const app = document.getElementById("app");
const loginStatus = document.getElementById("login-status");
const appStatus = document.getElementById("app-status");
const list = document.getElementById("list");
const detail = document.getElementById("detail");
const transcriptEl = document.getElementById("transcript");
const listenState = document.getElementById("listen-state");
let socket = null;
let calls = [];
let selected = null;
let lines = [];
let audio = null;
let node = null;
let listeningId = null;
let holdingId = null;
let csrf = "";
let micStream = null;
let micNode = null;
let micSource = null;
let micGain = null;
let micWatch = null;
let silentSince = 0;
let micWarned = false;
let micGeneration = 0;
let micStarting = null;
let takeoverPending = false;
let reconnectTimer = null;
let reconnectAttempt = 0;
let audioPaused = false;
let pendingStats = { trimmedMs: 0, clears: 0 };
// An optional panel (the soundboard) adds a function here. It gets each server message, and null when the controls change.
const panelHooks = [];

function notifyPanels(message) {
  for (const hook of panelHooks) {
    try {
      hook(message);
    } catch (error) {
      // A panel must not break the call controls.
    }
  }
}

function setStatus(el, text, ok) {
  el.textContent = text || "";
  el.className = ok ? "status ok" : "status";
}

function micConstraints() {
  return {
    audio: {
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 1,
    },
    video: false,
  };
}

const MIC_SILENT_TEXT = "Your microphone is silent. The other person cannot hear you.";
const RESUME_TEXT = "Tap Listen to resume audio.";

function showMicMeter(on) {
  const meter = document.getElementById("mic-meter");
  if (meter) meter.hidden = !on;
  const bar = document.getElementById("mic-level");
  if (!on && bar) bar.style.width = "0%";
}

function stopMicWatch() {
  if (micWatch) clearInterval(micWatch);
  micWatch = null;
  silentSince = 0;
  micWarned = false;
}

function armMicWatch() {
  stopMicWatch();
  silentSince = Date.now();
  micWatch = setInterval(() => {
    if (!holdingId || micWarned || !silentSince) return;
    if (Date.now() - silentSince < MIC_SILENCE_MS) return;
    micWarned = true;
    setStatus(appStatus, MIC_SILENT_TEXT);
  }, 500);
}

function noteMicFrame(bytes) {
  const level = mulawFrameLevel(bytes);
  const bar = document.getElementById("mic-level");
  // Frames go out at MIC_HEADROOM, so the meter scales them back: the same voice fills the same bar.
  if (bar) bar.style.width = Math.max(0, Math.min(100, Math.round((level / MIC_HEADROOM) * 500))) + "%";
  if (!mulawFrameSilent(bytes)) {
    silentSince = 0;
    if (micWarned) {
      micWarned = false;
      if (appStatus.textContent === MIC_SILENT_TEXT) setStatus(appStatus, "");
    }
    return;
  }
  if (!silentSince) silentSince = Date.now();
}

function b64urlToBuf(value) {
  const pad = "=".repeat((4 - (value.length % 4)) % 4);
  const b64 = (value + pad).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

function bufToB64url(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).split("+").join("-").split("/").join("_").replace(/=+$/g, "");
}

function creationOptions(options) {
  if (window.PublicKeyCredential && PublicKeyCredential.parseCreationOptionsFromJSON) {
    return PublicKeyCredential.parseCreationOptionsFromJSON(options);
  }
  return {
    ...options,
    challenge: b64urlToBuf(options.challenge),
    user: { ...options.user, id: b64urlToBuf(options.user.id) },
    excludeCredentials: (options.excludeCredentials || []).map((item) => ({ ...item, id: b64urlToBuf(item.id) })),
  };
}

function requestOptions(options) {
  if (window.PublicKeyCredential && PublicKeyCredential.parseRequestOptionsFromJSON) {
    return PublicKeyCredential.parseRequestOptionsFromJSON(options);
  }
  return {
    ...options,
    challenge: b64urlToBuf(options.challenge),
    allowCredentials: (options.allowCredentials || []).map((item) => ({ ...item, id: b64urlToBuf(item.id) })),
  };
}

function credentialJson(credential) {
  if (credential.toJSON) return credential.toJSON();
  const response = credential.response;
  const body = {
    id: credential.id,
    rawId: bufToB64url(credential.rawId),
    type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults(),
    response: {
      clientDataJSON: bufToB64url(response.clientDataJSON),
    },
  };
  if (response.attestationObject) body.response.attestationObject = bufToB64url(response.attestationObject);
  if (response.authenticatorData) body.response.authenticatorData = bufToB64url(response.authenticatorData);
  if (response.signature) body.response.signature = bufToB64url(response.signature);
  if (response.userHandle) body.response.userHandle = bufToB64url(response.userHandle);
  return body;
}

async function post(url, body, setupToken) {
  const headers = { "content-type": "application/json" };
  if (setupToken) headers["x-portal-setup-token"] = setupToken;
  const response = await fetch(url, { method: "POST", headers, body: body ? JSON.stringify(body) : "{}", credentials: "same-origin" });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || "Request failed.");
  return payload;
}

function openApp() {
  login.hidden = true;
  app.hidden = false;
  document.getElementById("logout").hidden = false;
  document.getElementById("subtitle").textContent = "Listening does not change the call.";
  connect();
}

async function showApp() {
  const response = await fetch("/portal/session", { credentials: "same-origin" });
  if (!response.ok) return;
  const body = await response.json();
  csrf = body.csrf || "";
  openApp();
}

function showLogin() {
  app.hidden = true;
  login.hidden = false;
  document.getElementById("logout").hidden = true;
  reconnectAttempt = 0;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (socket) socket.close();
}

document.getElementById("signin").addEventListener("click", async () => {
  setStatus(loginStatus, "");
  if (!window.PublicKeyCredential) {
    setStatus(loginStatus, "This browser cannot use a passkey.");
    return;
  }
  try {
    const options = await post("/portal/login/options");
    const credential = await navigator.credentials.get({ publicKey: requestOptions(options) });
    await post("/portal/login/verify", credentialJson(credential));
    showApp();
  } catch (error) {
    setStatus(loginStatus, error.message || "Passkey sign-in failed.");
  }
});

document.getElementById("register").addEventListener("click", async () => {
  setStatus(loginStatus, "");
  const setup = document.getElementById("setup").value.trim();
  if (!setup) {
    setStatus(loginStatus, "Enter the setup token from the server environment.");
    return;
  }
  if (!window.PublicKeyCredential) {
    setStatus(loginStatus, "This browser cannot create a passkey.");
    return;
  }
  try {
    const options = await post("/portal/register/options", {}, setup);
    const credential = await navigator.credentials.create({ publicKey: creationOptions(options) });
    await post("/portal/register/verify", credentialJson(credential), setup);
    document.getElementById("setup").value = "";
    setStatus(loginStatus, "Passkey saved on this device. Sign in with it.", true);
  } catch (error) {
    setStatus(loginStatus, error.message || "Could not create the passkey.");
  }
});

document.getElementById("logout").addEventListener("click", async () => {
  if (holdingId && socket && socket.readyState === 1) {
    socket.send(JSON.stringify({ type: "handback", callId: holdingId, csrf }));
  }
  await fetch("/portal/logout", { method: "POST", credentials: "same-origin" });
  holdingId = null;
  stopMic();
  stopAudio();
  showLogin();
});

function clock(total) {
  const seconds = Math.max(0, Math.floor(total));
  const minutes = Math.floor(seconds / 60);
  return String(minutes).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
}

function phoneText(phone) {
  const digits = String(phone || "").replace(/[^0-9]/g, "");
  if (digits.length === 11 && digits.startsWith("1")) {
    return "(" + digits.slice(1, 4) + ") " + digits.slice(4, 7) + "-" + digits.slice(7);
  }
  return phone;
}

function pill(kind, text) {
  const span = document.createElement("span");
  span.className = "pill " + kind;
  span.textContent = String(text || "").split("_").join(" ");
  return span;
}

function renderCalls() {
  list.textContent = "";
  if (!calls.length) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = "No live calls. When you dial, the call shows up here.";
    list.appendChild(p);
    return;
  }
  for (const call of calls) {
    const article = document.createElement("article");
    const title = document.createElement("h2");
    title.textContent = call.recipient || "Unknown";
    const meta = document.createElement("p");
    meta.className = "meta";
    meta.textContent = [phoneText(call.phone), call.voice || "eve"].join(" · ");
    const pills = document.createElement("p");
    pills.className = "pills";
    pills.appendChild(pill("type", call.type));
    pills.appendChild(pill("status", call.status));
    pills.appendChild(pill("time", clock(call.elapsedSeconds)));
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ghost";
    button.textContent = "Open";
    button.addEventListener("click", () => selectCall(call.id));
    article.appendChild(title);
    article.appendChild(meta);
    article.appendChild(pills);
    article.appendChild(button);
    list.appendChild(article);
  }
}

function renderTranscript() {
  transcriptEl.textContent = lines.length
    ? lines.map((line) => line.speaker + ": " + line.text).join("\\n")
    : "No transcript yet.";
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
}

function upsertLine(line) {
  if (line.itemId) {
    const existing = lines.find((item) => item.itemId === line.itemId);
    if (existing) {
      existing.text = line.text;
      existing.speaker = line.speaker;
      renderTranscript();
      return;
    }
  }
  lines.push(line);
  renderTranscript();
}

function showControls() {
  const holding = Boolean(holdingId && holdingId === selected);
  document.getElementById("takeover").hidden = !selected || holding;
  document.getElementById("handback").hidden = !holding;
  document.getElementById("hangup").hidden = !selected;
  notifyPanels(null);
}

function selectCall(id) {
  selected = id;
  lines = [];
  renderTranscript();
  const call = calls.find((item) => item.id === id);
  detail.hidden = false;
  document.getElementById("detail-name").textContent = call ? call.recipient : "Call";
  document.getElementById("detail-meta").textContent = call ? phoneText(call.phone) + " · " + call.type + " · " + (call.voice || "eve") : "";
  if (listeningId && listeningId !== id) stopListen();
  showControls();
  renderCalls();
}

function applyCalls(next) {
  const now = Date.now();
  calls = next.map((call) => ({ ...call, seenAt: now }));
  if (selected && !calls.some((call) => call.id === selected)) {
    stopListen();
    detail.hidden = true;
    selected = null;
    showControls();
  }
  renderCalls();
  if (selected) {
    const call = calls.find((item) => item.id === selected);
    if (call) document.getElementById("detail-meta").textContent = phoneText(call.phone) + " · " + call.type + " · " + (call.voice || "eve") + " · " + clock(call.elapsedSeconds);
  }
}

function audioContext() {
  if (!audio) {
    audio = new AudioContext();
    audio.onstatechange = noteAudioState;
  }
  return audio;
}

function primeAudio() {
  audioContext();
  if (audio.state !== "running") return audio.resume();
  return Promise.resolve();
}

// A lock screen, a tab switch, or a phone call can stop the audio. Ask for it
// back while listening. Callee frames that piled up meanwhile are stale, so
// drop them. The assistant's queue is kept.
function noteAudioState() {
  if (!audio || !listeningId) return;
  if (audio.state !== "running") {
    resumeAudio();
    return;
  }
  if (!audioPaused) return;
  audioPaused = false;
  if (node) node.port.postMessage({ clearCallee: 1 });
  if (appStatus.textContent === RESUME_TEXT) setStatus(appStatus, "");
  document.getElementById("listen").hidden = true;
  document.getElementById("stop").hidden = false;
}

function resumeAudio() {
  if (!audio || !listeningId || audio.state === "running" || audio.state === "closed") return;
  audioPaused = true;
  audio.resume().then(() => {
    if (audio.state !== "running") askForTap();
  }).catch(askForTap);
}

function askForTap() {
  if (!listeningId) return;
  setStatus(appStatus, RESUME_TEXT);
  document.getElementById("listen").hidden = false;
  document.getElementById("stop").hidden = true;
}

async function ensureAudio() {
  const resumePromise = primeAudio();
  if (!node) {
    await audio.audioWorklet.addModule("/portal/worklet.js");
    node = new AudioWorkletNode(audio, "mix-player", { outputChannelCount: [1] });
    node.port.onmessage = (event) => noteWorkletStats(event.data);
    node.connect(audio.destination);
  }
  await resumePromise;
  if (audio.state !== "running") await audio.resume();
}

function stopMic() {
  if (micStream) micStream.getTracks().forEach((track) => track.stop());
  micStream = null;
  if (micSource) micSource.disconnect();
  if (micNode) micNode.disconnect();
  if (micGain) micGain.disconnect();
  micSource = null;
  micNode = null;
  micGain = null;
  stopMicWatch();
  showMicMeter(false);
}

function clearAssistantAudio() {
  if (node) node.port.postMessage({ clear: 1 });
}

function noteWorkletStats(data) {
  if (!listeningId || !data || typeof data.trimmedMs !== "number") return;
  pendingStats.trimmedMs += data.trimmedMs;
  sendListenStats();
}

// Stats go out as increments since the last report, so a reconnect or a
// second Listen never counts the same audio twice.
function sendListenStats() {
  if (!listeningId || !socket || socket.readyState !== 1) return;
  const trimmedMs = Math.floor(pendingStats.trimmedMs);
  socket.send(JSON.stringify({ type: "listen_stats", callId: listeningId, trimmedMs, clears: pendingStats.clears }));
  pendingStats = { trimmedMs: pendingStats.trimmedMs - trimmedMs, clears: 0 };
}

function stopAudio() {
  listeningId = null;
  audioPaused = false;
  pendingStats = { trimmedMs: 0, clears: 0 };
  if (appStatus.textContent === RESUME_TEXT) setStatus(appStatus, "");
  if (node) node.port.postMessage({ reset: 1 });
  document.getElementById("listen").hidden = false;
  document.getElementById("stop").hidden = true;
  if (!holdingId) listenState.textContent = "";
  notifyPanels(null);
}

function stopListen() {
  if (holdingId && socket && socket.readyState === 1) {
    socket.send(JSON.stringify({ type: "handback", callId: holdingId, csrf }));
  }
  holdingId = null;
  takeoverPending = false;
  stopMic();
  sendListenStats();
  if (socket && socket.readyState === 1 && listeningId) socket.send(JSON.stringify({ type: "unlisten" }));
  stopAudio();
  showControls();
}

function stopStream(stream) {
  if (stream) stream.getTracks().forEach((track) => track.stop());
}

function attachMicStream(stream) {
  if (!audio || !stream) return;
  if (micStream && micStream !== stream) stopStream(micStream);
  micStream = stream;
  if (!micNode) return;
  if (micSource) micSource.disconnect();
  micSource = audio.createMediaStreamSource(micStream);
  micSource.connect(micNode);
}

function beginMicRequest() {
  const generation = ++micGeneration;
  return { generation, micPromise: navigator.mediaDevices.getUserMedia(micConstraints()) };
}

function adoptMicStream(generation, stream) {
  if (generation !== micGeneration || (!holdingId && !takeoverPending)) {
    stopStream(stream);
    return false;
  }
  attachMicStream(stream);
  if (holdingId && !micNode) startMic();
  return true;
}

async function startMic() {
  if (!micStream || !audio) return;
  if (micNode) {
    attachMicStream(micStream);
    return;
  }
  if (micStarting) return micStarting;
  micStarting = ensureAudio().then(() => {
    if (!holdingId || !micStream || micNode) return;
    const stream = micStream;
    micNode = new AudioWorkletNode(audio, "mic-capture");
    micSource = audio.createMediaStreamSource(stream);
    micSource.connect(micNode);
    micGain = audio.createGain();
    micGain.gain.value = 0;
    micNode.connect(micGain);
    micGain.connect(audio.destination);
    micNode.port.onmessage = (event) => {
      if (!holdingId || !socket || socket.readyState !== 1) return;
      const bytes = new Uint8Array(event.data);
      noteMicFrame(bytes);
      socket.send(event.data);
    };
    showMicMeter(true);
    armMicWatch();
  }).finally(() => {
    micStarting = null;
  });
  return micStarting;
}

document.getElementById("listen").addEventListener("click", async () => {
  if (!selected) return;
  setStatus(appStatus, "");
  try {
    await ensureAudio();
    if (!socket || socket.readyState !== 1) throw new Error("The live connection is down.");
    socket.send(JSON.stringify({ type: "listen", callId: selected }));
  } catch (error) {
    setStatus(appStatus, error.message || "Could not start audio.");
  }
});

document.getElementById("stop").addEventListener("click", stopListen);

document.getElementById("takeover").addEventListener("click", async () => {
  if (!selected || !csrf) return;
  setStatus(appStatus, "");
  let micPromise = null;
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("This browser cannot use the microphone.");
    }
    takeoverPending = true;
    audioContext();
    const resumePromise = audio.state !== "running" ? audio.resume() : Promise.resolve();
    stopMic();
    const request = beginMicRequest();
    micPromise = request.micPromise;
    await resumePromise;
    await ensureAudio();
    if (!socket || socket.readyState !== 1) throw new Error("The live connection is down.");
    if (listeningId !== selected) socket.send(JSON.stringify({ type: "listen", callId: selected }));
    const stream = await request.micPromise;
    micPromise = null;
    adoptMicStream(request.generation, stream);
    socket.send(JSON.stringify({ type: "takeover", callId: selected, csrf }));
  } catch (error) {
    takeoverPending = false;
    if (micPromise) micPromise.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => {});
    stopMic();
    setStatus(appStatus, error.message || "Could not take over.");
  }
});

document.getElementById("handback").addEventListener("click", () => {
  if (!holdingId || !socket || socket.readyState !== 1) return;
  socket.send(JSON.stringify({ type: "handback", callId: holdingId, csrf }));
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") resumeAudio();
});

document.getElementById("hangup").addEventListener("click", () => {
  if (!selected || !csrf || !socket || socket.readyState !== 1) return;
  if (!window.confirm("Hang up this call?")) return;
  socket.send(JSON.stringify({ type: "hangup", callId: selected, csrf }));
});

function releaseHold(callId) {
  if (holdingId !== callId) return;
  holdingId = null;
  takeoverPending = false;
  // The rest of a clip comes on the assistant's channel now. What this page already has of it plays first.
  if (node) node.port.postMessage({ handback: 1 });
  stopMic();
  showControls();
  if (listeningId) listenState.textContent = "Listening. The people on the call cannot hear you.";
}

function handleMessage(data) {
  if (typeof data === "string") {
    const message = JSON.parse(data);
    if (message.type === "calls") applyCalls(message.calls || []);
    if (message.type === "transcript" && message.callId === selected) {
      lines = message.lines || [];
      renderTranscript();
    }
    if (message.type === "line" && message.callId === selected) upsertLine(message);
    if (message.type === "listening" && message.callId === selected) {
      listeningId = message.callId;
      document.getElementById("listen").hidden = true;
      document.getElementById("stop").hidden = false;
      if (holdingId !== message.callId) listenState.textContent = "Listening. The people on the call cannot hear you.";
    }
    if (message.type === "assistant_clear" && message.callId === listeningId) {
      clearAssistantAudio();
      // A takeover from this page clears too. Count only the clears it did not ask for, and
      // report each one now so a clear just before the call ends is not lost.
      if (!takeoverPending && !holdingId) {
        pendingStats.clears += 1;
        sendListenStats();
      }
    }
    // The owner stopped the clip while holding the call: drop what this page still has of it.
    if (message.type === "clip_clear" && message.callId === listeningId && node) node.port.postMessage({ clearClip: 1 });
    if (message.type === "takeover" && message.ok && message.callId === selected) {
      holdingId = message.callId;
      takeoverPending = false;
      clearAssistantAudio();
      showControls();
      listenState.textContent = "You are on the call. The assistant is quiet. You will hear the caller.";
      showMicMeter(true);
      startMic().catch((error) => setStatus(appStatus, error.message || "Could not start the microphone."));
    }
    if (message.type === "handback" && message.callId && (message.callId === holdingId || message.callId === selected)) {
      releaseHold(message.callId);
      if (message.reason === "reconnect") setStatus(appStatus, "The connection dropped, so the assistant is speaking again.");
      if (message.reason === "transfer") setStatus(appStatus, "A transfer started, so you are off the call.");
    }
    if (message.type === "notice") setStatus(appStatus, message.text || "");
    if (message.type === "hungup" && message.callId === selected) {
      holdingId = null;
      takeoverPending = false;
      stopMic();
      sendListenStats();
      if (socket && socket.readyState === 1 && listeningId) socket.send(JSON.stringify({ type: "unlisten" }));
      stopAudio();
      showControls();
      setStatus(appStatus, "The call has ended.", true);
    }
    if (message.type === "ended" && message.callId === listeningId) {
      if (holdingId === message.callId) {
        holdingId = null;
        stopMic();
      }
      stopAudio();
      showControls();
    }
    if (message.type === "error") {
      if (!holdingId) stopMic();
      setStatus(appStatus, message.message || "Something went wrong.");
    }
    notifyPanels(message);
    return;
  }
  if (!node || !listeningId) return;
  const bytes = new Uint8Array(data);
  if (bytes.length < 2) return;
  if (!portalHearsFrame(Boolean(holdingId), bytes[0])) return;
  const mulaw = bytes.slice(1);
  node.port.postMessage({ ch: bytes[0], mulaw }, [mulaw.buffer]);
}

function connect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(proto + "//" + location.host + "/portal/stream");
  socket.binaryType = "arraybuffer";
  socket.onopen = () => {
    reconnectAttempt = 0;
    setStatus(appStatus, "");
    if (listeningId) socket.send(JSON.stringify({ type: "listen", callId: listeningId }));
    if (holdingId && csrf) socket.send(JSON.stringify({ type: "takeover", callId: holdingId, csrf }));
  };
  socket.onmessage = (event) => handleMessage(event.data);
  socket.onclose = () => {
    socket = null;
    if (app.hidden) return;
    setStatus(appStatus, "Reconnecting.");
    const delay = reconnectAttempt === 0 ? 0 : Math.min(4000, 1000 * 2 ** (reconnectAttempt - 1));
    reconnectAttempt += 1;
    if (reconnectAttempt >= 2) {
      fetch("/portal/session", { credentials: "same-origin" }).then((response) => {
        if (app.hidden) return;
        if (response.status === 401) {
          showLogin();
          return;
        }
        reconnectTimer = setTimeout(connect, delay);
      }).catch(() => {
        if (app.hidden) return;
        reconnectTimer = setTimeout(connect, delay);
      });
      return;
    }
    reconnectTimer = setTimeout(connect, delay);
  };
}

fetch("/portal/session", { credentials: "same-origin" }).then((response) => {
  if (response.ok) showApp();
}).catch(() => {});
`;
