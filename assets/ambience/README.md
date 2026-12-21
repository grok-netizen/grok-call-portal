# Ambience recordings (BOB_AMBIENCE_PRESETS_ENABLED)

An optional slot for real recordings of the background presets a personal person call can ask for. Today it holds no
audio: every preset is made in code. `home` is the room tone in `src/voice/ambience.ts`, and `car`, `outdoors`,
`cafe`, `office`, and `rain` are made in `src/voice/ambience-scenes.ts`. Nothing is downloaded, at build time or at
run time.

## The slot

`assets/ambience/<preset>.wav`, where `<preset>` is `car`, `outdoors`, `cafe`, `office`, or `rain`. `home` has no
slot: it is always the procedural room tone.

When a valid file is there, a call with that preset plays it in place of the procedural scene. A file that is not
valid is skipped and the procedural scene plays. If a scene ever has neither, the call plays `home` and the server
logs `ambience preset ... source: "fallback"`. The loader is `sceneLoop()` in `src/voice/ambience-presets.ts`. It
reads each file once per process, the first time a call uses that preset.

## Format

- RIFF WAVE, plain PCM: format 1. Not float, and not WAVE_FORMAT_EXTENSIBLE.
- 8000 Hz, mono, 16-bit little-endian.
- At least 5 s. 20 to 60 s is better, so the loop does not repeat audibly.
- No more than 8 MB (over 8 minutes). A bigger file is not read.
- Not silent: RMS above -70 dBFS with any DC offset taken out. Otherwise its level does not matter.

On load, the server takes out DC and crossfades the last 0.5 s into the start, so the loop has no seam. It scales the
loop to unit RMS and softens peaks above 2.6 times the RMS to at most 3.2 times (about 10 dB). A recording whose
transients that soft limit cannot hold (a peak still over 3.3 times the RMS afterwards, such as a door slam) is skipped.
It plays at `BOB_AMBIENCE_LEVEL_DB` plus the preset's trim, kept to -48 to -38 dBFS RMS.

One way to convert a recording:

```bash
ffmpeg -i source.flac -ac 1 -ar 8000 -c:a pcm_s16le assets/ambience/rain.wav
```

## What may be in one

These rules are hard. The following trip VAD, barge-in, ASR, and answering-machine detection, so none of them may be
in a recording:

- human voices, speech, babble, laughter, or crowd murmur
- music
- beeps, alarms, ringtones, or any steady tone

Keep transients under about +10 dB over the recording's own RMS: no door slams, horns, barking dogs, or sirens. Steady,
low-key backgrounds only.

## Licensing

Only two kinds of recording are allowed:

- CC0 (public domain)
- The owner's own original recordings

Nothing else: no Coffitivity, no "free for personal use", no license that requires attribution, and no unclear
source. Record each file's source and license in [LICENSES.md](LICENSES.md), one row per file, in the same commit
that adds the file.

## Listening

`npm run ambience:samples` renders 30 s previews of every preset into `out/ambience/` (gitignored), as a call sends
them: at the default level and at +20 dB for listening. A file in this slot shows as `asset` in its output.
