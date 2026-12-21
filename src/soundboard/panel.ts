import type { ClipLibrary } from "./clips.js";

/** What a disabled button says, in plain words. The page shows it; the server decides it. */
export const SOUNDBOARD_REASON_TEXT: Record<string, string> = {
  not_answered: "Sounds open once the call is answered",
  amd_pending: "Checking who answered…",
  machine: "Not on voicemail",
  disclosure: "Waiting for the disclosure",
  disclosure_cut: "The disclosure was cut off, so sounds stay off on this call",
  phone_tree: "Not while in a phone menu",
  screening: "Not during call screening",
  transfer: "Not during a transfer",
  whisper: "Not during a transfer",
  ending: "Call is ending",
  cooldown: "Wait a moment",
  cap: "Sound limit reached for this call",
  disabled: "Sounds are off",
  not_listening: "Listen to the call to play sounds",
  unknown_clip: "That sound is not available",
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/**
 * The Soundboard panel for the live-call card, under the listen and Take over controls, in the
 * page's Desk Chat tokens: a 3-column grid of emoji and label buttons, a Stop button, and a
 * "Preview here only" switch. Only on the page when PORTAL_SOUNDBOARD_ENABLED is on.
 */
export function soundboardPanel(library: ClipLibrary): { css: string; html: string } {
  const keys = library.clips
    .map(
      (clip) =>
        `            <button id="sb-${clip.id}" class="sb-key" type="button" disabled aria-describedby="sb-reason"><span class="sb-emoji" aria-hidden="true"><svg class="sb-ring" viewBox="0 0 42 42" focusable="false"><circle cx="21" cy="21" r="19" pathLength="100" /></svg>${escapeHtml(clip.emoji)}</span><span class="sb-label">${escapeHtml(clip.label)}</span></button>\n`,
    )
    .join("");
  const html = `        <section id="soundboard" class="panel soundboard" aria-labelledby="sb-title">
          <div class="sb-head">
            <h3 class="panel-title" id="sb-title">Soundboard</h3>
            <label class="sb-preview"><input id="sb-preview" type="checkbox" /> Preview here only</label>
          </div>
          <div class="sb-grid" role="group" aria-label="Sounds">
${keys}          </div>
          <div class="sb-foot">
            <p class="sb-reason" id="sb-reason" aria-live="polite">${SOUNDBOARD_REASON_TEXT.not_listening}</p>
            <button id="sb-stop" class="stop soft" type="button" disabled>Stop sound</button>
          </div>
        </section>
`;
  const css = `    /* Portal soundboard (PORTAL_SOUNDBOARD_ENABLED). */
    .soundboard { display: grid; gap: 12px; margin-top: 20px; }
    .sb-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; }
    .sb-preview { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; color: var(--muted); font-size: .9375rem; font-weight: 600; cursor: pointer; }
    .sb-preview input { width: 20px; height: 20px; margin: 0; accent-color: var(--accent); }
    .sb-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
    button.sb-key {
      flex-direction: column;
      gap: 4px;
      min-height: 76px;
      padding: 8px 4px;
      border-color: var(--line-strong);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      color: var(--ink);
      font-size: .8125rem;
      line-height: 1.2;
      text-align: center;
    }
    .sb-emoji { position: relative; display: grid; place-items: center; width: 36px; height: 36px; font-size: 1.5rem; line-height: 1; }
    .sb-ring { position: absolute; top: -3px; left: -3px; width: 42px; height: 42px; transform: rotate(-90deg); pointer-events: none; }
    .sb-ring circle { fill: none; stroke: var(--accent); stroke-width: 3; stroke-linecap: round; stroke-dasharray: 100; stroke-dashoffset: 100; opacity: 0; }
    .sb-key.playing { border-color: var(--signal); box-shadow: 0 0 0 1px var(--edge); }
    .sb-key.playing .sb-ring circle { opacity: 1; animation: sb-ring var(--sb-ms, 1000ms) linear forwards; }
    .sb-label { max-width: 100%; overflow-wrap: break-word; -webkit-hyphens: auto; hyphens: auto; }
    .sb-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .sb-reason { min-height: 1.45em; color: var(--muted); font-size: .9375rem; line-height: 1.45; }
    #sb-stop { flex: none; min-height: 44px; padding: 0 18px; }
    @keyframes sb-ring { from { stroke-dashoffset: 100; } to { stroke-dashoffset: 0; } }
    @media (hover: hover) {
      button.sb-key:hover:not(:disabled) { background: var(--hover); border-color: var(--edge-strong); box-shadow: none; }
    }
    @media (max-width: 599px) {
      /* The pinned controls rest just above the panel instead of at the card's foot. */
      .actions { margin-bottom: 0; border-radius: 0; }
      .soundboard { margin-top: calc(16px + env(safe-area-inset-bottom)); padding: 12px; }
      .sb-grid { gap: 6px; }
      button.sb-key { padding: 8px 2px; font-size: .75rem; }
    }
    @media (forced-colors: active) {
      .sb-ring circle { stroke: Highlight; }
      .sb-key.playing { outline: 2px solid Highlight; }
    }
`;
  return { css, html };
}

/**
 * The panel's page script, added to the end of /portal/app.js when the soundboard is on. It runs
 * in the same script as the page, so it reads the page's call, listen, takeover, socket, and
 * token, and gets each server message through panelHooks.
 */
export function soundboardScript(library: ClipLibrary): string {
  const clips = library.clips.map((clip) => ({ id: clip.id, label: clip.label, durationMs: clip.durationMs }));
  return `
// Portal soundboard (PORTAL_SOUNDBOARD_ENABLED).
const SB_CLIPS = ${JSON.stringify(clips)};
const SB_REASONS = ${JSON.stringify(SOUNDBOARD_REASON_TEXT)};
const sbReason = document.getElementById("sb-reason");
const sbStop = document.getElementById("sb-stop");
const sbPreview = document.getElementById("sb-preview");
const sbKeys = SB_CLIPS.map((clip) => ({ clip, el: document.getElementById("sb-" + clip.id) }));
const sbBuffers = new Map();
let sbState = null;
let sbNotice = "";
let sbWaitUntil = 0;
let sbRing = null;
let sbSource = null;
let sbGeneration = 0;

function sbText(reason) {
  return SB_REASONS[reason] || "Sounds are not available right now";
}

function sbLabel(id) {
  const clip = SB_CLIPS.find((item) => item.id === id);
  return clip ? clip.label : "";
}

function sbSetRing(id, ms) {
  for (const key of sbKeys) {
    const on = key.clip.id === id;
    if (!on) {
      key.el.className = "sb-key";
      continue;
    }
    // Take the class off and back on, so the ring starts over for a second play of the same sound.
    key.el.className = "sb-key";
    void key.el.offsetWidth;
    if (key.el.style && key.el.style.setProperty) key.el.style.setProperty("--sb-ms", Math.max(0, Math.round(ms)) + "ms");
    key.el.className = "sb-key playing";
  }
}

function sbStartRing(id, ms, local) {
  sbRing = { id, local };
  sbSetRing(id, ms);
}

function sbStopRing() {
  sbRing = null;
  sbSetRing(null, 0);
}

function sbStopLocal() {
  // A preview still loading is called off too.
  sbGeneration += 1;
  const source = sbSource;
  sbSource = null;
  if (source) {
    try {
      source.onended = null;
      source.stop();
    } catch (error) {
      // It may have ended already.
    }
  }
  if (sbRing && sbRing.local) sbStopRing();
}

function sbRender() {
  const listening = Boolean(selected && listeningId === selected);
  const state = sbState && sbState.callId === selected ? sbState : null;
  const preview = Boolean(sbPreview.checked);
  const waiting = Date.now() < sbWaitUntil;
  const open = Boolean(listening && state && state.allowed && !waiting);
  for (const key of sbKeys) key.el.disabled = preview ? false : !open;
  sbStop.disabled = preview ? !sbSource : !(listening && state && state.playing);
  let text = "";
  if (preview) text = "Preview plays the sound on this device only. The call does not hear it.";
  else if (!listening) text = sbText("not_listening");
  else if (!state) text = sbText("not_answered");
  else if (!state.allowed) text = sbText(state.reason);
  else if (waiting) text = sbText("cooldown");
  else if (state.playing) text = "Playing " + sbLabel(state.playing) + " on the call";
  else text = sbNotice;
  sbReason.textContent = text;
}

function sbMessage(message) {
  if (!message) {
    if (!selected || (sbState && sbState.callId !== selected)) sbState = null;
    if (sbRing && !sbRing.local && !(listeningId && listeningId === selected)) sbStopRing();
    sbRender();
    return;
  }
  if (message.callId && message.callId !== selected) return;
  if (message.type === "soundboard_state") {
    sbState = { callId: message.callId, allowed: Boolean(message.allowed), reason: message.reason || null, playing: message.playing || null };
    if (sbRing && !sbRing.local && sbRing.id !== sbState.playing) sbStopRing();
    if (sbState.playing && !sbRing) {
      const clip = SB_CLIPS.find((item) => item.id === sbState.playing);
      if (clip) sbStartRing(clip.id, clip.durationMs, false);
    }
    if (sbState.allowed) sbNotice = "";
  }
  if (message.type === "soundboard_ack") {
    sbNotice = "";
    if (!sbPreview.checked) sbStopLocal();
    sbStartRing(message.clipId, message.durationMs, false);
  }
  if (message.type === "soundboard_denied") {
    if (message.reason === "cooldown") {
      sbWaitUntil = Date.now() + (Number(message.retryAfterMs) || 3000);
      setTimeout(sbRender, Math.max(0, sbWaitUntil - Date.now()) + 20);
    } else {
      sbNotice = sbText(message.reason);
    }
  }
  if (message.type === "ended" || message.type === "hungup") {
    sbState = null;
    if (sbRing && !sbRing.local) sbStopRing();
  }
  sbRender();
}

async function sbPlayLocal(clip) {
  // Ask for the audio inside the tap, before any wait, so iPhone Safari lets it play.
  const resume = primeAudio();
  sbStopLocal();
  const generation = sbGeneration;
  try {
    await resume;
    let buffer = sbBuffers.get(clip.id);
    if (!buffer) {
      const response = await fetch("/portal/soundboard/" + clip.id + ".mp3", { credentials: "same-origin" });
      if (!response.ok) throw new Error("That sound could not be loaded.");
      const bytes = await response.arrayBuffer();
      buffer = await new Promise((resolve, reject) => audio.decodeAudioData(bytes, resolve, reject));
      sbBuffers.set(clip.id, buffer);
    }
    // A later tap, Stop, or Preview switched off while it loaded wins.
    if (generation !== sbGeneration || !sbPreview.checked) return;
    const source = audio.createBufferSource();
    source.buffer = buffer;
    source.connect(audio.destination);
    source.onended = () => {
      if (sbSource !== source) return;
      sbSource = null;
      if (sbRing && sbRing.local) sbStopRing();
      sbRender();
    };
    sbSource = source;
    source.start();
    sbStartRing(clip.id, buffer.duration * 1000, true);
  } catch (error) {
    setStatus(appStatus, (error && error.message) || "That sound could not be played.");
  }
  sbRender();
}

for (const key of sbKeys) {
  key.el.addEventListener("click", () => {
    if (sbPreview.checked) {
      sbPlayLocal(key.clip);
      return;
    }
    if (!selected || !csrf || !socket || socket.readyState !== 1) return;
    sbNotice = "";
    socket.send(JSON.stringify({ type: "soundboard_play", callId: selected, clipId: key.clip.id, csrf }));
  });
}

sbStop.addEventListener("click", () => {
  if (sbPreview.checked) {
    sbStopLocal();
    sbRender();
    return;
  }
  if (!selected || !csrf || !socket || socket.readyState !== 1) return;
  socket.send(JSON.stringify({ type: "soundboard_stop", callId: selected, csrf }));
});

sbPreview.addEventListener("change", () => {
  if (!sbPreview.checked) sbStopLocal();
  sbRender();
});

panelHooks.push(sbMessage);
sbRender();
`;
}
