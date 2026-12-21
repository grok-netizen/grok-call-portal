# Custom Soundboard Clips

The live portal includes an optional soundboard that can mix short audio clips into a live call. No third-party audio clips are bundled in this repository so you can add your own licensed or original clips.

## How to add your own clips

1. Drop one or more short `.mp3` or `.wav` files (8 seconds or shorter) into `public/portal/soundboard/`, using lowercase slug filenames such as `chime.mp3` or `bell.mp3`.
2. Ensure `ffmpeg` (with `libsoxr`) is installed locally, then run:
   ```bash
   node scripts/soundboard/build-clips.mjs
   ```
   This resamples each clip to 8 kHz mono 16-bit PCM (`assets/soundboard/<id>.pcm`), normalizes loudness to -20 LUFS with a -6 dBFS ceiling, and writes `assets/soundboard/manifest.json` with SHA-256 checksums.
3. Enable the soundboard in your environment with `PORTAL_SOUNDBOARD_ENABLED=true`.

Each manifest entry has the shape:
```json
{
  "id": "chime",
  "label": "Chime",
  "emoji": "🔔",
  "durationMs": 950,
  "sha256": "...",
  "sourceSha256": "..."
}
```
