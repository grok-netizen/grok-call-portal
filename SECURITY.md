# Security Policy

## Supported Versions

Security fixes are applied to the `main` branch.

## Reporting a Vulnerability

Please report security vulnerabilities privately via GitHub Security Advisories on this repository rather than opening a public issue. Include reproduction steps and the affected component (e.g., `/portal`, `/mcp`, Twilio webhook validation, or audio bridge).

## Production Hardening Checklist

Before exposing your deployment publicly:

1. **Close passkey registration after setup:** Register your device(s) at `/portal` using `PORTAL_SETUP_TOKEN`, then set `PORTAL_REGISTRATION_OPEN=false`.
2. **Use strong random secrets:** Generate `API_AUTH_TOKEN`, `PORTAL_SESSION_SECRET` (32+ chars), and `PORTAL_SETUP_TOKEN` (24+ chars) with `openssl rand -hex 32`.
3. **Keep Twilio signature verification enabled:** Never set `TWILIO_VALIDATE_SIGNATURES=false` in production.
4. **Serve strictly over HTTPS:** WebAuthn passkeys and Twilio Media Streams (`wss://`) require HTTPS in production.
5. **Configure retention:** `TRANSCRIPT_RETENTION_DAYS` defaults to `30` days so stored call metadata and transcripts are pruned automatically.
6. **Compliance & consent:** You are solely responsible for complying with local and federal call-recording consent laws (one-party vs. two-party/all-party consent), telemarketing/DNC regulations, and AI disclosure rules in your jurisdiction.
