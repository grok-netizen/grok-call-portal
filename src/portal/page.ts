// The header wordmark. The word in <span> is drawn in the accent color.
function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The soundboard panel is only passed in when PORTAL_SOUNDBOARD_ENABLED is on. Without it the page is unchanged. */
export function portalPage(soundboard?: { css: string; html: string } | null, title = "Grok Call Portal"): string {
  const brand = escapeHtml(title.trim() || "Grok Call Portal");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="color-scheme" content="dark light" />
  <meta name="theme-color" content="#0a1122" media="(prefers-color-scheme: dark)" />
  <meta name="theme-color" content="#e7eef8" media="(prefers-color-scheme: light)" />
  <title>Live calls · ${brand}</title>
  <link rel="preload" href="/portal/fonts/oswald.woff2" as="font" type="font/woff2" crossorigin />
  <link rel="preload" href="/portal/fonts/source-sans-3.woff2" as="font" type="font/woff2" crossorigin />
  <style>
    @font-face {
      font-family: "Oswald";
      font-style: normal;
      font-weight: 200 700;
      font-display: swap;
      src: url("/portal/fonts/oswald.woff2") format("woff2");
    }
    @font-face {
      font-family: "Source Sans 3";
      font-style: normal;
      font-weight: 200 900;
      font-display: swap;
      src: url("/portal/fonts/source-sans-3.woff2") format("woff2");
    }
    /* Portal theme tokens. Dark is the default. */
    :root {
      color-scheme: dark;
      --radius-lg: 18px;
      --radius: 14px;
      --radius-sm: 12px;
      --ease-out: cubic-bezier(.22, 1, .36, 1);
      --dur: 220ms;
      --font-display: "Oswald", system-ui, sans-serif;
      --font-body: "Source Sans 3", system-ui, -apple-system, "Segoe UI", sans-serif;
      --bar-h: 64px;

      --canvas: #070b16;
      --rail: #0a1122;
      --rail-edge: #1b2a45;
      --surface: #0d1527;
      --surface-2: #121c31;
      --hover: #17233b;
      --line: rgba(125, 211, 252, .10);
      --line-strong: rgba(125, 211, 252, .20);
      --edge: rgba(61, 224, 255, .20);
      --edge-strong: rgba(61, 224, 255, .42);
      --ink: #eaf1fb;
      --muted: #a4b2c8;
      --heading-cool: #bdf4ff;
      --accent: #3de0ff;
      --accent-text: #74e8ff;
      --on-accent: #021219;
      --signal: #3de0ff;
      --gradient: linear-gradient(135deg, #7aebff 0%, #3de0ff 40%, #a58bff 100%);
      --panel-line: rgba(61, 224, 255, .28);
      --panel-bg: rgba(61, 224, 255, .06);
      --field-line: rgba(61, 224, 255, .75);
      --field-ring: rgba(61, 224, 255, .18);
      --row-bg: rgba(7, 11, 22, .35);
      --quiet-hover: rgba(255, 255, 255, .04);
      --ok: #2ed8b6;
      --ok-ink: #7eead3;
      --ok-bg: rgba(46, 216, 182, .12);
      --ok-line: rgba(46, 216, 182, .40);
      --ok-halo: rgba(46, 216, 182, .20);
      --urgent: #f0626b;
      --urgent-ink: #ff9aa0;
      --urgent-bg: rgba(240, 98, 107, .12);
      --urgent-line: rgba(240, 98, 107, .40);
      --danger-line: rgba(240, 98, 107, .60);
      /* White on #f0626b is only 3.2:1, so the solid danger button uses dark text. */
      --on-danger: #021219;
      --link: #8ccbff;
      --focus: #ffd166;
      --glow-accent: rgba(61, 224, 255, .25);
      --glow-danger: rgba(240, 98, 107, .25);
      --beacon: 61, 224, 255;
      --shadow-sm: 0 1px 2px rgba(0, 0, 0, .5);
      --shadow: 0 10px 30px rgba(0, 0, 0, .5);
      --shadow-pop: 0 22px 56px rgba(0, 0, 0, .6), 0 0 0 1px rgba(61, 224, 255, .10);
      --shadow-card: inset 0 1px 0 rgba(255, 255, 255, .04), 0 24px 60px rgba(0, 0, 0, .45);
      --shadow-up: 0 -14px 28px -18px rgba(0, 0, 0, .8);
      --glow: radial-gradient(1200px 600px at 50% -10%, rgba(61, 224, 255, .08), transparent 60%);
    }
    @media (prefers-color-scheme: light) {
      :root {
        color-scheme: light;
        --canvas: #eef3fa;
        --rail: #e7eef8;
        --rail-edge: #d2ddec;
        --surface: #ffffff;
        --surface-2: #f7fafd;
        --hover: #edf3fa;
        --line: rgba(14, 40, 80, .10);
        --line-strong: rgba(14, 40, 80, .18);
        --edge: rgba(11, 135, 166, .24);
        --edge-strong: rgba(11, 135, 166, .50);
        --ink: #0b1426;
        --muted: #475670;
        --heading-cool: #0b4a5c;
        --accent: #22c9ec;
        --accent-text: #006a82;
        --on-accent: #021219;
        --signal: #0b87a6;
        --gradient: linear-gradient(135deg, #5ce1ff 0%, #22c9ec 40%, #9c8bff 100%);
        --panel-line: rgba(11, 135, 166, .28);
        --panel-bg: rgba(11, 135, 166, .06);
        --field-line: rgba(11, 135, 166, .75);
        --field-ring: rgba(11, 135, 166, .18);
        --row-bg: rgba(255, 255, 255, .75);
        --quiet-hover: rgba(14, 40, 80, .04);
        --ok: #0e8f75;
        --ok-ink: #0b6b57;
        --ok-bg: rgba(14, 143, 117, .09);
        --ok-line: rgba(14, 143, 117, .32);
        --ok-halo: rgba(14, 143, 117, .18);
        --urgent: #c2343f;
        --urgent-ink: #a8262f;
        --urgent-bg: rgba(194, 52, 63, .08);
        --urgent-line: rgba(194, 52, 63, .32);
        --danger-line: rgba(194, 52, 63, .60);
        --on-danger: #ffffff;
        --link: #0a5fb4;
        --focus: #b4410f;
        --glow-accent: rgba(34, 201, 236, .30);
        --glow-danger: rgba(194, 52, 63, .25);
        --beacon: 34, 201, 236;
        --shadow-sm: 0 1px 2px rgba(14, 40, 80, .08);
        --shadow: 0 10px 28px rgba(14, 40, 80, .10);
        --shadow-pop: 0 22px 56px rgba(14, 40, 80, .16), 0 0 0 1px rgba(11, 135, 166, .10);
        --shadow-card: inset 0 1px 0 rgba(255, 255, 255, .8), 0 1px 2px rgba(14, 40, 80, .08), 0 10px 28px rgba(14, 40, 80, .10);
        --shadow-up: 0 -14px 28px -18px rgba(14, 40, 80, .35);
        --glow: radial-gradient(1200px 520px at 100% -10%, rgba(34, 201, 236, .10), transparent 60%);
      }
    }

    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    html {
      min-height: 100%;
      scroll-padding-top: calc(var(--bar-h) + env(safe-area-inset-top) + 16px);
      background: var(--glow), var(--canvas);
      background-repeat: no-repeat;
      -webkit-text-size-adjust: 100%;
      text-size-adjust: 100%;
    }
    body {
      margin: 0;
      min-height: 100vh;
      min-height: 100dvh;
      color: var(--ink);
      font: 400 1rem/1.5 var(--font-body);
      -webkit-font-smoothing: antialiased;
      -webkit-tap-highlight-color: transparent;
    }
    ::selection { background: rgba(61, 224, 255, .3); }
    h1, h2, h3 { margin: 0; font-family: var(--font-display); font-weight: 600; }
    p { margin: 0; }
    a { color: var(--link); text-decoration: underline; text-underline-offset: 3px; }
    @media (hover: hover) { a:hover { text-decoration-thickness: 2px; } }

    header.bar {
      position: sticky;
      top: 0;
      z-index: 20;
      background: var(--rail);
      border-bottom: 1px solid var(--rail-edge);
      padding: calc(8px + env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) 8px max(16px, env(safe-area-inset-left));
    }
    .bar-in {
      max-width: 720px;
      min-height: 48px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .brand svg { flex: none; }
    .wordmark {
      font: 600 1.25rem/1.2 var(--font-display);
      letter-spacing: .02em;
      color: var(--ink);
      white-space: nowrap;
    }
    .wordmark span { color: var(--accent-text); }

    main {
      box-sizing: content-box;
      max-width: 720px;
      margin: 0 auto;
      padding: 20px max(16px, env(safe-area-inset-right)) calc(40px + env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
    }
    .card {
      background: linear-gradient(180deg, var(--surface-2), var(--surface));
      border: 1px solid var(--edge-strong);
      border-radius: var(--radius-lg);
      box-shadow: var(--shadow-card);
      padding: 24px 20px;
    }
    .eyebrow {
      margin: 0 0 8px;
      color: var(--accent-text);
      font-size: .8125rem;
      font-weight: 700;
      line-height: 1.4;
      letter-spacing: .12em;
      text-transform: uppercase;
    }
    .title { margin: 0 0 12px; font-size: clamp(1.75rem, 6vw, 2.5rem); line-height: 1.15; }
    .lede { margin-bottom: 20px; color: var(--muted); font-size: 1.0625rem; line-height: 1.5; }
    .meta { color: var(--muted); font-size: .9375rem; line-height: 1.45; }
    .panel {
      padding: 16px;
      border: 1px solid var(--panel-line);
      border-radius: var(--radius);
      background: var(--panel-bg);
    }
    .panel-title {
      display: flex;
      align-items: center;
      gap: 8px;
      color: var(--heading-cool);
      font-size: 1rem;
      font-weight: 700;
      line-height: 1.4;
    }
    .panel-title svg { flex: none; color: var(--accent-text); }

    button {
      -webkit-appearance: none;
      appearance: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      min-height: 48px;
      padding: 0 22px;
      border: 1px solid transparent;
      border-radius: 999px;
      background: var(--gradient) border-box;
      color: var(--on-accent);
      font: inherit;
      font-weight: 700;
      line-height: 1.2;
      cursor: pointer;
      touch-action: manipulation;
      transition: transform var(--dur) var(--ease-out), box-shadow var(--dur) var(--ease-out), background-color var(--dur) var(--ease-out), border-color var(--dur) var(--ease-out);
    }
    /* Opacity, not a transform: a transform would shrink the call card's tap area. */
    button:active:not(:disabled) { opacity: .82; }
    button:disabled { opacity: .55; cursor: default; }
    button:focus-visible, input:focus-visible, summary:focus-visible, a:focus-visible {
      outline: 3px solid var(--focus);
      outline-offset: 3px;
    }
    button.ghost, #takeover {
      background: transparent;
      color: var(--ink);
      border-color: var(--line-strong);
    }
    button.stop { background: var(--urgent); color: var(--on-danger); }
    button.stop.soft { background: transparent; color: var(--urgent-ink); border-color: var(--danger-line); }
    @media (hover: hover) {
      button:hover:not(:disabled) { transform: translateY(-1px); box-shadow: 0 10px 24px var(--glow-accent); }
      button.ghost:hover:not(:disabled), #takeover:hover:not(:disabled) { background: var(--quiet-hover); border-color: var(--edge-strong); box-shadow: none; }
      button.stop:hover:not(:disabled) { box-shadow: 0 10px 24px var(--glow-danger); }
      button.stop.soft:hover:not(:disabled) { background: var(--urgent-bg); box-shadow: none; }
    }

    p.status { min-height: 1.5em; color: var(--urgent-ink); font-size: .9375rem; line-height: 1.5; }
    p.status.ok { color: var(--ok-ink); }
    /* The slot keeps one line of room. A longer message lays over what is below, so nothing moves. */
    .status-slot {
      position: sticky;
      top: calc(var(--bar-h) + env(safe-area-inset-top) + 8px);
      z-index: 10;
      height: 40px;
      margin-bottom: 12px;
      pointer-events: none;
    }
    #app-status {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      min-height: 40px;
      padding: 8px 14px;
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
    }
    #app-status:not(:empty) {
      pointer-events: auto;
      background: linear-gradient(var(--urgent-bg), var(--urgent-bg)), var(--surface);
      border-color: var(--urgent-line);
      box-shadow: var(--shadow);
    }
    #app-status.ok:not(:empty) {
      background: linear-gradient(var(--ok-bg), var(--ok-bg)), var(--surface);
      border-color: var(--ok-line);
    }

    #signin { width: 100%; }
    #login details { margin-top: 20px; padding: 0; }
    /* Last in the card, so a message of any length moves nothing. */
    #login-status { margin-top: 12px; }
    #login-status:empty { min-height: 0; margin-top: 0; }
    /* Block, not flex: older iOS Safari ignores flex on <summary>. */
    #login summary {
      position: relative;
      display: block;
      list-style: none;
      min-height: 52px;
      padding: 15px 48px 15px 16px;
      border-radius: var(--radius);
      cursor: pointer;
    }
    #login summary::-webkit-details-marker { display: none; }
    #login summary::after {
      content: "";
      position: absolute;
      top: calc(50% - 7px);
      right: 22px;
      width: 8px;
      height: 8px;
      border-right: 2px solid currentColor;
      border-bottom: 2px solid currentColor;
      transform: rotate(45deg);
      transition: transform var(--dur) var(--ease-out);
    }
    #login details[open] summary::after { transform: translateY(4px) rotate(225deg); }
    .register { display: grid; gap: 8px; padding: 0 16px 16px; }
    .register label { font-size: .9375rem; font-weight: 700; }
    #setup {
      -webkit-appearance: none;
      appearance: none;
      width: 100%;
      min-height: 48px;
      padding: 10px 16px;
      border: 1px solid var(--line-strong);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      color: var(--ink);
      font: 400 16px/1.3 var(--font-body);
      transition: border-color var(--dur) var(--ease-out), box-shadow var(--dur) var(--ease-out);
    }
    #setup:focus { border-color: var(--field-line); box-shadow: 0 0 0 3px var(--field-ring); }
    #register { width: 100%; margin-top: 8px; }

    #list { display: grid; gap: 12px; }
    #list article {
      position: relative;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      grid-template-areas: "name open" "meta open" "pills pills";
      align-items: center;
      column-gap: 12px;
      row-gap: 4px;
      padding: 14px 16px;
      border: 1px solid var(--line-strong);
      border-radius: var(--radius);
      background: var(--surface);
      box-shadow: var(--shadow-sm);
      transition: background-color var(--dur) var(--ease-out), border-color var(--dur) var(--ease-out);
    }
    #list article h2 { grid-area: name; color: var(--heading-cool); font-size: 1.25rem; line-height: 1.2; overflow-wrap: anywhere; }
    #list article .meta { grid-area: meta; }
    #list article .pills { grid-area: pills; display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    #list article button { grid-area: open; align-self: start; padding: 0 16px 0 20px; }
    #list article button::before { content: ""; position: absolute; inset: 0; border-radius: var(--radius); }
    /* A transform would shrink this card-wide tap area to the button. */
    #list article button:hover { transform: none; }
    #list article button::after {
      content: "";
      width: 7px;
      height: 7px;
      border-top: 2px solid currentColor;
      border-right: 2px solid currentColor;
      transform: rotate(45deg);
    }
    #list article:focus-within { border-color: var(--edge-strong); }
    @media (hover: hover) {
      #list article:hover { background: var(--hover); border-color: var(--edge-strong); }
      #list article:hover button.ghost { background: transparent; }
    }
    #list .empty {
      display: grid;
      justify-items: center;
      gap: 14px;
      padding: 28px 16px 24px;
      border: 1px solid var(--panel-line);
      border-radius: var(--radius);
      background: var(--panel-bg);
      color: var(--muted);
      text-align: center;
      text-wrap: balance;
    }
    #list .empty::before {
      content: "";
      width: 12px;
      height: 12px;
      margin: 10px 0 6px;
      border-radius: 50%;
      background: var(--accent);
      box-shadow: 0 0 0 9px rgba(var(--beacon), .14), 0 0 0 20px rgba(var(--beacon), .06);
      animation: beacon 3.2s var(--ease-out) infinite;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 1px 8px;
      border: 1px solid var(--line-strong);
      border-radius: 999px;
      color: var(--muted);
      font-size: .6875rem;
      font-weight: 700;
      line-height: 1.5;
      letter-spacing: .07em;
      text-transform: uppercase;
      white-space: nowrap;
    }
    .pill.time { font-variant-numeric: tabular-nums; }
    .pill.live { color: var(--ok-ink); }
    .pill.live .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 3px var(--ok-halo); }
    .pill.on-call { display: none; color: var(--on-accent); background: var(--gradient) border-box; border-color: transparent; }

    #detail { margin-top: 16px; transition: border-color var(--dur) var(--ease-out), box-shadow var(--dur) var(--ease-out); }
    .state { display: flex; align-items: center; min-height: 24px; margin-bottom: 12px; }
    #detail:has(#stop:not([hidden])) .pill.live .dot { animation: live 1.8s var(--ease-out) infinite; }
    #detail:has(#handback:not([hidden])) .pill.live { display: none; }
    #detail:has(#handback:not([hidden])) .pill.on-call { display: inline-flex; }
    #detail:has(#handback:not([hidden])) { border-color: var(--signal); box-shadow: 0 0 0 1px var(--edge), 0 0 36px var(--edge), var(--shadow-card); }
    #detail-name { font-size: clamp(1.5rem, 5.5vw, 2.125rem); line-height: 1.15; overflow-wrap: anywhere; }
    #detail-meta { margin-top: 6px; }
    .note { display: grid; }
    .note > p { grid-area: 1 / 1; }
    .note > p[aria-hidden] { visibility: hidden; }
    .listen-note { margin-top: 12px; }
    .listening { color: var(--ok-ink); font-weight: 600; line-height: 1.45; }

    .transcript { margin-top: 20px; }
    .transcript h3 {
      margin-bottom: 8px;
      color: var(--muted);
      font: 700 .8125rem/1.4 var(--font-body);
      letter-spacing: .12em;
      text-transform: uppercase;
    }
    #transcript {
      margin: 0;
      max-height: 320px;
      overflow: auto;
      padding: 12px 14px;
      border: 1px solid var(--line);
      border-radius: var(--radius-sm);
      background: var(--surface-2);
      color: var(--ink);
      font: 400 .9375rem/1.55 var(--font-body);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .actions { display: grid; gap: 12px; margin-top: 20px; }
    .mic { display: flex; align-items: center; gap: 10px; }
    .mic-label {
      flex: none;
      color: var(--muted);
      font-size: .75rem;
      font-weight: 700;
      letter-spacing: .1em;
      text-transform: uppercase;
    }
    .meter {
      flex: 1;
      height: 10px;
      overflow: hidden;
      border-radius: 999px;
      background: var(--surface-2);
      box-shadow: inset 0 0 0 1px var(--line);
    }
    .meter > span { display: block; width: 0%; height: 100%; border-radius: inherit; background: var(--ok); transition: width 90ms linear; }
    .buttons {
      display: grid;
      grid-template-columns: 1fr 1fr;
      grid-template-areas: "listen take" "rule rule" "hang hang";
      gap: 10px;
    }
    .buttons::before { content: ""; grid-area: rule; height: 1px; background: var(--line); }
    #listen, #stop { grid-area: listen; }
    #takeover, #handback { grid-area: take; }
    #hangup { grid-area: hang; }

    @media (max-width: 599px) {
      html { scroll-padding-bottom: calc(184px + env(safe-area-inset-bottom)); }
      /* The script adds the elapsed time to this line after 2s, which can wrap it. */
      #detail-meta { min-height: 2.9em; }
      .actions {
        position: sticky;
        bottom: 0;
        z-index: 5;
        margin: 20px -20px -24px;
        padding: 12px 20px calc(16px + env(safe-area-inset-bottom));
        border-top: 1px solid var(--line);
        border-radius: 0 0 calc(var(--radius-lg) - 1px) calc(var(--radius-lg) - 1px);
        background: var(--surface);
        box-shadow: var(--shadow-up);
      }
    }
    @media (max-width: 359px) {
      .brand { gap: 8px; }
      .brand svg { width: 32px; height: 32px; }
      .wordmark { font-size: 1.125rem; }
      #logout { padding: 0 16px; }
      .buttons button { padding: 0 12px; }
    }
    @media (min-width: 600px) {
      #signin, #register { width: auto; justify-self: start; }
      .actions { padding-top: 20px; border-top: 1px solid var(--line); }
      /* Below the buttons here, so they do not move when it appears. */
      #mic-meter { order: 1; }
      .buttons {
        grid-template-columns: minmax(132px, auto) minmax(132px, auto) 1fr 1px minmax(132px, auto);
        grid-template-areas: "listen take . rule hang";
      }
      .buttons::before { width: 1px; height: auto; align-self: stretch; margin: 4px 0; background: var(--line-strong); }
    }
    @media (min-width: 720px) {
      main { padding-top: 40px; }
      .card { padding: 40px 44px; }
    }

    @keyframes live { 0%, 100% { box-shadow: 0 0 0 3px var(--ok-halo); } 50% { box-shadow: 0 0 0 6px transparent; } }
    @keyframes beacon { 0%, 100% { opacity: .85; } 50% { opacity: 1; box-shadow: 0 0 0 12px rgba(var(--beacon), .12), 0 0 0 26px rgba(var(--beacon), .04); } }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { animation: none !important; transition: none !important; }
      button:hover:not(:disabled) { transform: none; }
    }
    @media (forced-colors: active) {
      html, body, .card, .panel, #app-status:not(:empty), .pill.on-call, button { background-image: none; }
      body, .card, #detail, #app-status:not(:empty), button, #setup:focus { box-shadow: none !important; }
      button { border-color: ButtonText; }
      #app-status:empty { border-style: none; }
      .meter { border: 1px solid CanvasText; }
      .meter > span { forced-color-adjust: none; background: Highlight; }
    }
${soundboard?.css ?? ""}  </style>
</head>
<body>
  <header class="bar">
    <div class="bar-in">
      <div class="brand">
        <svg viewBox="0 0 64 64" width="40" height="40" aria-hidden="true"><defs><linearGradient id="mark-wedge" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7aebff"/><stop offset=".4" stop-color="#3de0ff"/><stop offset="1" stop-color="#a58bff"/></linearGradient></defs><rect x="6" y="10" width="52" height="40" rx="8" fill="#0a1122" stroke="#1b2a45" stroke-width="1.5"/><path d="M14 14h36" stroke="#bdf4ff" stroke-opacity=".28" stroke-width="1.5" stroke-linecap="round"/><path d="M16 36h32" stroke="#3de0ff" stroke-opacity=".55" stroke-width="2" stroke-linecap="round"/><path d="M32 18 40 34H24Z" fill="url(#mark-wedge)"/></svg>
        <span class="wordmark">${brand}</span>
      </div>
      <button id="logout" class="ghost" type="button" hidden>Sign out</button>
    </div>
  </header>
  <main>
    <section id="login" class="card">
      <p class="eyebrow">${brand}</p>
      <h1 class="title">Live calls</h1>
      <p class="lede">Sign in with your passkey. Listening does not change the call.</p>
      <button id="signin" type="button">Sign in with a passkey</button>
      <details class="panel">
        <summary class="panel-title">Register this device</summary>
        <div class="register">
          <label for="setup">Setup token</label>
          <input id="setup" type="password" autocomplete="off" />
          <button id="register" type="button">Create a passkey</button>
        </div>
      </details>
      <p class="status" id="login-status" role="status"></p>
    </section>
    <section id="app" hidden>
      <div class="status-slot"><p class="status" id="app-status" role="status"></p></div>
      <section class="card">
        <p class="eyebrow">${brand}</p>
        <h1 class="title">Live calls</h1>
        <p class="lede" id="subtitle">Listening does not change the call.</p>
        <div id="list"></div>
      </section>
      <section id="detail" class="card" hidden>
        <p class="state">
          <span class="pill live"><span class="dot"></span>Live</span>
          <span class="pill on-call">You’re on the call</span>
        </p>
        <h2 id="detail-name"></h2>
        <p class="meta" id="detail-meta"></p>
        <div class="note listen-note">
          <p class="listening" id="listen-state" aria-live="polite"></p>
          <!-- The longest listening line, invisible, so a shorter one does not move what is below. -->
          <p class="listening" aria-hidden="true">You are on the call. The assistant is quiet. You will not hear the caller.</p>
        </div>
        <div class="transcript">
          <h3>Transcript</h3>
          <pre id="transcript">No transcript yet.</pre>
        </div>
        <div class="actions">
          <div id="mic-meter" class="mic" hidden>
            <span class="mic-label">Microphone</span>
            <div class="meter" aria-hidden="true"><span id="mic-level"></span></div>
          </div>
          <div class="buttons">
            <button id="listen" type="button">Listen</button>
            <button id="stop" class="stop soft" type="button" hidden>Stop</button>
            <button id="takeover" type="button" hidden>Take over</button>
            <button id="handback" type="button" hidden>Hand back</button>
            <button id="hangup" class="stop" type="button" hidden>Hang up</button>
          </div>
        </div>
${soundboard?.html ?? ""}      </section>
    </section>
  </main>
  <script src="/portal/app.js"></script>
</body>
</html>`;
}
