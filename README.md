# Grok Call Portal

An open-source personal AI phone caller powered by **Twilio Media Streams** and **xAI Grok Voice Realtime** (`grok-voice-3.0`), complete with a **passkey-protected live listening & mic-takeover web portal** (`/portal`) and a **Streamable HTTP MCP server** (`/mcp`).

Have your AI assistant make phone calls for you — dinner reservations, appointments, navigating IVR phone trees, waiting on hold — while you listen live from your phone or desktop, watch the real-time transcript, and jump on the mic with one click whenever you want to take over.

## Foolproof Setup with Grok Bot (2 minutes)

No coding needed. Copy each prompt below into your Grok Bot, one at a time, and let it do the setup for you.

**Prompt 1: Deploy and wire it up**

```text
Please set up Grok Call Portal for me from https://github.com/grok-netizen/grok-call-portal. I am not a coder, so do the technical steps yourself and explain anything I need to do in plain English.

1. Deploy the repo to Railway as a new service, built from its Dockerfile.
2. Attach a persistent Railway volume mounted at /data.
3. Generate a public Railway domain for the service. The app picks up PUBLIC_BASE_URL and PORTAL_ORIGIN from it automatically.
4. Generate three random secrets and set them as Railway variables: API_AUTH_TOKEN, PORTAL_SESSION_SECRET, and PORTAL_SETUP_TOKEN. Never paste these secrets into chat; show them to me only through a secure input or keep them in Railway.
5. Ask me for my Twilio Account SID, Twilio Auth Token, and Twilio phone number, and my xAI API key, using secure inputs, and set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER, and XAI_API_KEY.
6. If I want calls to show my own mobile or office number, help me verify it as a Verified Caller ID in Twilio and add it to ALLOWED_CALLER_IDS.
7. Set LIVE_PORTAL_ENABLED=true, PORTAL_REGISTRATION_OPEN=true, and OWNER_NAME to my name.
8. Wait until https://<my-app>.up.railway.app/health reports ok.
9. Walk me through registering my passkey: open https://<my-app>.up.railway.app/portal, expand "Register this device", enter the PORTAL_SETUP_TOKEN, and register with Face ID, Touch ID, or my password manager. Then remind me to set PORTAL_REGISTRATION_OPEN=false.
```

**Prompt 2: Connect it to Grok Bot**

```text
Please connect Grok Call Portal to yourself as an MCP server at https://<your-app>.up.railway.app/mcp (replace <your-app> with my Railway domain), using Streamable HTTP with the header "Authorization: Bearer <API_AUTH_TOKEN>". Ask me for API_AUTH_TOKEN through a secure input; never ask me to paste it into chat. Then confirm the connection by listing its tools (place_personal_call, place_call_and_wait, get_call, get_call_transcript, get_recording, list_calls, hangup_call).

From now on, whenever I ask you to make a personal call, use place_personal_call, and set from_number to my caller ID when I have one configured. Right after each call is placed, send me my portal link, https://<your-app>.up.railway.app/portal, so I can listen in live, follow the transcript, or tap Take Over to talk on the call myself.
```

---

## Features

- **Real-time Voice Bridge:** Low-latency bidirectional audio between Twilio Media Streams and xAI Realtime (`grok-voice-3.0`) with barge-in handling and subtle background ambience options.
- **Live Listening & Mic Takeover Portal (`/portal`):**
  - Protected by WebAuthn passkeys (Face ID / Touch ID / hardware key) + HMAC-signed HttpOnly cookies.
  - Listen to active calls live in your browser with zero impact on call audio.
  - Real-time scrolling transcript for both sides of the call.
  - One-click **Take Over** (mute the AI and speak directly through your browser mic) and **Hand Back** (return control to the AI), plus instant **Hang Up**.
  - Automatic dead-socket heartbeat so dropped mobile connections release mic takeover cleanly.
- **MCP Server (`/mcp`):** Connects directly to Grok Bot, Claude Desktop / Claude Code, Cursor, or any Streamable HTTP MCP client with 7 focused tools:
  - `place_personal_call`
  - `place_call_and_wait`
  - `get_call`
  - `get_call_transcript`
  - `get_recording`
  - `list_calls`
  - `hangup_call`
- **Custom Caller IDs:** Support for `TWILIO_FROM_NUMBER` plus per-call `from_number` verified against `ALLOWED_CALLER_IDS` and your Twilio account.
- **Phone Trees & Call Screeners:** `call_mode: "phone_tree"` skips answering-machine detection, enables DTMF `send_digits`, and stays quiet on hold.
- **Built-in Hardening:** Twilio webhook signature validation, bearer auth on `/mcp` and API routes, rate limiting on `/portal`, `/mcp`, and API endpoints, security headers, and 30-day automatic transcript/call retention by default.

---

## Quick Start: Deploy on Railway

Deploying on Railway gives you the Twilio bridge, xAI voice caller, `/mcp` endpoint, and `/portal` UI in one service.

1. **Create a new Railway project** from this GitHub repository (Railway automatically builds using the included `Dockerfile` and `railway.toml`).
2. **Attach a persistent Volume** mounted at `/data` (stores the SQLite database for call logs, transcripts, DNC list, and passkey credentials).
3. **Generate a public domain** in Railway Service Settings → Networking → **Generate Domain**.
   - `PUBLIC_BASE_URL` and `PORTAL_ORIGIN` are **automatically derived** from Railway's `RAILWAY_PUBLIC_DOMAIN` environment variable — no manual URL copy-pasting required!
4. **Set the essential environment variables** (see `.env.example`):
   - `TWILIO_ACCOUNT_SID`
   - `TWILIO_AUTH_TOKEN`
   - `TWILIO_FROM_NUMBER` (E.164 format, e.g. `+15555550100`)
   - `XAI_API_KEY`
   - `API_AUTH_TOKEN` (`openssl rand -hex 32`)
   - `LIVE_PORTAL_ENABLED=true`
   - `PORTAL_SESSION_SECRET` (`openssl rand -hex 32`)
   - `PORTAL_SETUP_TOKEN` (`openssl rand -hex 24`)
   - `PORTAL_REGISTRATION_OPEN=true`
   - `OWNER_NAME` (your name)
5. Wait for `/health` to report `{"ok":true,"service":"grok-call-portal"}`.

---

## Twilio Setup & Custom Caller IDs

1. Buy or verify a phone number in the [Twilio Console](https://console.twilio.com) and set it as `TWILIO_FROM_NUMBER`.
2. Outbound calls configure their own webhook URLs dynamically from `PUBLIC_BASE_URL` — you do not need to manually configure inbound webhook URLs for outbound calling.
3. **Optional custom caller IDs (`ALLOWED_CALLER_IDS`):**
   - Verify any additional number (such as your office or mobile number) under **Phone Numbers → Manage → Verified Caller IDs** in Twilio.
   - Add those E.164 numbers as a comma-separated list in `ALLOWED_CALLER_IDS` (e.g. `+15555550101,+15555550102`).
   - Pass `from_number` when placing a call to dial from that verified number.

---

## First-Time Passkey Registration (`/portal`)

1. Open `https://<your-domain>/portal` in Safari, Chrome, or your mobile browser.
2. Expand **Register this device**, paste your `PORTAL_SETUP_TOKEN`, and click **Register passkey** to save a passkey (Face ID, Touch ID, 1Password, or hardware key).
3. Repeat on any additional device you want to use (e.g. your phone and laptop).
4. Once your devices are registered, set `PORTAL_REGISTRATION_OPEN=false` in your environment so no new devices can register.
5. Sign in anytime with **Sign in with passkey**.

---

## Connecting an MCP Client

The server exposes a Streamable HTTP MCP endpoint at `https://<your-domain>/mcp` authenticated with `Authorization: Bearer <API_AUTH_TOKEN>`.

### Grok Bot / Generic Streamable HTTP MCP

```json
{
  "mcpServers": {
    "grok-call-portal": {
      "url": "https://<your-domain>/mcp",
      "headers": {
        "Authorization": "Bearer <API_AUTH_TOKEN>"
      }
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "grok-call-portal": {
      "type": "streamable-http",
      "url": "https://<your-domain>/mcp",
      "headers": {
        "Authorization": "Bearer <API_AUTH_TOKEN>"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add --transport http grok-call-portal https://<your-domain>/mcp \
  --header "Authorization: Bearer <API_AUTH_TOKEN>"
```

---

## Running Locally with Docker Compose

```bash
cp .env.example .env
# Edit .env with your Twilio, xAI, and token values (set PUBLIC_BASE_URL to your HTTPS tunnel URL)
docker compose up --build -d
```

For local development without Docker (Node 22+):

```bash
npm ci
npm run typecheck
npm test
npm run dev
```

You can also place a quick test call from the CLI:

```bash
npm run call -- --to +15555550100 --recipient "Front Desk" --goal "Ask what time they close tonight"
```

---

## Optional: Custom Soundboard

The live portal includes an optional soundboard that can mix short audio clips into a live call. No third-party audio clips are bundled in this repo. See [`assets/soundboard/README.md`](assets/soundboard/README.md) for instructions on adding your own licensed or original `.mp3`/`.wav` clips and enabling `PORTAL_SOUNDBOARD_ENABLED=true`.

---

## Legal & Compliance Notice

- **Call-recording consent:** Recording laws vary by jurisdiction (one-party vs. two-party / all-party consent). If `RECORD_CALLS=true`, ensure your usage and `RECORDING_NOTICE` comply with all applicable federal, state, and local laws.
- **AI disclosure & telemarketing:** Never misrepresent an AI assistant as a human when asked, and do not use this software for unsolicited telemarketing, robocalls, or calls to numbers on Do-Not-Call lists.

## License

MIT — see [`LICENSE`](LICENSE).
