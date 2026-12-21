// BOB_AMBIENCE_PRESETS_ENABLED: the background a personal person call asks for, under Bob's voice. home is
// BOB_AMBIENCE_ENABLED's room tone, the default. The others are scenes made in src/voice/ambience-scenes.ts, or
// recordings in assets/ambience/. None has voices, speech, babble, music, or tones in it.

export const AMBIENCE_PRESETS = ["home", "car", "outdoors", "cafe", "office", "rain"] as const;
export type AmbiencePreset = (typeof AMBIENCE_PRESETS)[number];

/** The refusal code for an ambience that is not a preset's name. */
export const AMBIENCE_INVALID = "AMBIENCE_INVALID";

/** Where a call's preset came from: its own ambience, the last one kept for the number it calls, or home. */
export type AmbienceSource = "param" | "sticky" | "default";

export function isAmbiencePreset(value: unknown): value is AmbiencePreset {
  return typeof value === "string" && (AMBIENCE_PRESETS as readonly string[]).includes(value);
}

/** Omitted or null is no choice. Anything else must be a preset's exact name. */
export function parseAmbience(value: unknown): { ok: true; preset: AmbiencePreset | null } | { ok: false; message: string } {
  if (value === undefined || value === null) return { ok: true, preset: null };
  if (isAmbiencePreset(value)) return { ok: true, preset: value };
  return { ok: false, message: "ambience must be home, car, outdoors, cafe, office, or rain." };
}

/** A stored value read back: a preset, or null for anything else. */
export function storedAmbience(value: unknown): AmbiencePreset | null {
  return isAmbiencePreset(value) ? value : null;
}

/**
 * What a new personal call keeps and plays. `presetsApply` is BOB_AMBIENCE_ENABLED and BOB_AMBIENCE_PRESETS_ENABLED on a
 * person call: then a call with no ambience of its own takes the last one kept for its number (`lastForNumber`, asked
 * only then), or home. Otherwise it keeps its own ambience as it came, and nothing is looked up.
 */
export function chooseAmbience(
  requested: AmbiencePreset | null,
  presetsApply: boolean,
  lastForNumber: () => AmbiencePreset | null,
): { kept: AmbiencePreset | null; preset: AmbiencePreset; source: AmbienceSource } {
  if (requested) return { kept: requested, preset: requested, source: "param" };
  const last = presetsApply ? lastForNumber() : null;
  if (last) return { kept: last, preset: last, source: "sticky" };
  return { kept: null, preset: "home", source: "default" };
}
