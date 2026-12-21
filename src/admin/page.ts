function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function adminPage(title = "Grok Call Portal"): string {
  const safeTitle = esc(title.trim() || "Grok Call Portal");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} — call log</title>
  <style>
    :root {
      --ink: #1c1915;
      --paper: #f6f1e7;
      --card: #fffdf8;
      --line: #e2d8c8;
      --pine: #1e3a32;
      --pine-2: #2f5c4e;
      --brass: #8c6a32;
      --danger: #8d2f2f;
      --ok: #1f6b45;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: "Iowan Old Style", Palatino, "Palatino Linotype", Georgia, serif;
      color: var(--ink);
      background: radial-gradient(1200px 500px at 10% -10%, #efe4cf, transparent), var(--paper);
    }
    header {
      background: var(--pine);
      color: #f6f1e7;
      padding: 28px 20px 22px;
    }
    header h1 { margin: 0; font-weight: 600; font-size: 1.7rem; letter-spacing: 0.01em; }
    header p { margin: 6px 0 0; color: #d9cbb4; font-size: 0.98rem; }
    main { max-width: 980px; margin: 0 auto; padding: 20px 16px 48px; }
    .panel {
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 14px;
      padding: 16px;
      margin-bottom: 16px;
    }
    label { display: block; font-size: 0.85rem; letter-spacing: 0.04em; text-transform: uppercase; color: var(--brass); }
    .row { display: flex; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
    input {
      flex: 1;
      min-width: 220px;
      border: 1px solid var(--line);
      background: #fff;
      border-radius: 10px;
      padding: 10px 12px;
      font: 0.95rem/1.4 ui-sans-serif, system-ui, sans-serif;
    }
    button {
      border: 0;
      background: var(--pine-2);
      color: white;
      border-radius: 10px;
      padding: 10px 14px;
      font: 600 0.95rem/1.2 ui-sans-serif, system-ui, sans-serif;
      cursor: pointer;
    }
    button.ghost { background: transparent; color: var(--pine); border: 1px solid var(--line); }
    .status { font: 0.92rem/1.4 ui-sans-serif, system-ui, sans-serif; min-height: 1.2em; color: var(--danger); }
    .cards { display: grid; gap: 12px; }
    article {
      background: var(--card);
      border: 1px solid var(--line);
      border-radius: 14px;
      padding: 14px 14px 10px;
    }
    article header { background: transparent; color: inherit; padding: 0; display: flex; justify-content: space-between; gap: 12px; }
    h2 { margin: 0; font-size: 1.15rem; }
    .meta { margin: 6px 0 0; color: #5e564c; font: 0.9rem/1.45 ui-sans-serif, system-ui, sans-serif; }
    .badge {
      align-self: flex-start;
      border-radius: 999px;
      padding: 4px 8px;
      font: 600 0.75rem/1 ui-sans-serif, system-ui, sans-serif;
      background: #efe6d6;
      color: var(--pine);
      white-space: nowrap;
    }
    .badge.warn { background: #f3dfd2; color: var(--danger); }
    .badge.ok { background: #dceadf; color: var(--ok); }
    pre {
      white-space: pre-wrap;
      font: 0.9rem/1.45 ui-sans-serif, system-ui, sans-serif;
      background: #f3eee4;
      border-radius: 10px;
      padding: 10px;
      margin: 10px 0 4px;
    }
    .empty { color: #5e564c; font: 1rem/1.5 ui-sans-serif, system-ui, sans-serif; }
  </style>
</head>
<body>
  <header>
    <h1>${safeTitle}</h1>
    <p>Outbound calls. AI assistant, human follow-up.</p>
  </header>
  <main>
    <section class="panel">
      <label for="token">API token</label>
      <div class="row">
        <input id="token" type="password" autocomplete="off" placeholder="Paste the API auth token" />
        <button id="load" type="button">Load calls</button>
      </div>
      <p class="status" id="status"></p>
    </section>
    <div id="list" class="cards"></div>
  </main>
  <script>
    const tokenInput = document.getElementById("token");
    const statusEl = document.getElementById("status");
    const list = document.getElementById("list");
    const saved = sessionStorage.getItem("callPortalToken");
    if (saved) tokenInput.value = saved;

    function maskPhone(phone) {
      const text = String(phone || "");
      const digits = text.replace(/\\D/g, "");
      if (digits.length < 6) return "***";
      return text.slice(0, Math.min(5, text.length - 4)) + "***" + digits.slice(-4);
    }

    function callerIdLabel(call) {
      if (!call.callerIdSource) return null;
      if (call.callerIdSource === "verified_override") return "caller ID override " + maskPhone(call.fromNumber);
      return "caller ID " + call.callerIdSource;
    }

    function badge(call) {
      const outcome = call.outcome || call.status;
      const warn = call.callerIdSource === "fallback" || call.status === "refused" || call.outcome === "opted_out";
      const ok = call.outcome === "callback_booked" || call.outcome === "interested";
      const cls = warn ? "badge warn" : ok ? "badge ok" : "badge";
      return '<span class="' + cls + '">' + outcome + "</span>";
    }

    async function load() {
      const token = tokenInput.value.trim();
      sessionStorage.setItem("callPortalToken", token);
      statusEl.textContent = "";
      list.textContent = "";
      if (!token) {
        statusEl.textContent = "Enter the API token from the server environment.";
        return;
      }
      const response = await fetch("/calls?limit=50", { headers: { authorization: "Bearer " + token } });
      const body = await response.json();
      if (!response.ok) {
        statusEl.textContent = body.error || "Could not load calls.";
        return;
      }
      if (!body.calls.length) {
        const p = document.createElement("p");
        p.className = "empty";
        p.textContent = "No calls yet. Place a call via the MCP server, /personal-calls API, or CLI and it will show up here.";
        list.appendChild(p);
        return;
      }
      for (const call of body.calls) {
        const article = document.createElement("article");
        const head = document.createElement("header");
        const title = document.createElement("h2");
        title.textContent = call.leadName + " · " + call.phone;
        head.appendChild(title);
        head.insertAdjacentHTML("beforeend", badge(call));
        article.appendChild(head);
        const meta = document.createElement("p");
        meta.className = "meta";
        const bits = [
          call.type,
          call.status,
          callerIdLabel(call),
          call.durationSeconds != null ? call.durationSeconds + "s" : null,
          call.callbackTime ? "callback " + call.callbackTime : null,
          call.transferStatus ? "transfer " + call.transferStatus : null,
          call.productInterest,
          call.error,
          new Date(call.createdAt).toLocaleString()
        ].filter(Boolean);
        meta.textContent = bits.join(" · ");
        article.appendChild(meta);
        const button = document.createElement("button");
        button.className = "ghost";
        button.type = "button";
        button.textContent = "Transcript";
        button.addEventListener("click", async () => {
          const detail = await fetch("/calls/" + call.id, { headers: { authorization: "Bearer " + token } });
          const full = await detail.json();
          let pre = article.querySelector("pre");
          if (!pre) {
            pre = document.createElement("pre");
            article.appendChild(pre);
          }
          if (!detail.ok) {
            pre.textContent = full.error || "Could not load this call.";
            return;
          }
          const lines = (full.transcript || []).map((line) => line.speaker + ": " + line.text);
          pre.textContent = lines.length ? lines.join("\\n") : "No transcript yet.";
        });
        article.appendChild(button);
        list.appendChild(article);
      }
    }
    document.getElementById("load").addEventListener("click", load);
    if (saved) load();
  </script>
</body>
</html>`;
}
