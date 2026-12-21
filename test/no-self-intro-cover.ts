import assert from "node:assert/strict";

// NO_SELF_INTRO_ENABLED now covers every opener (calls 0a48344e and 28c49fa2): the owner's own voice says only that it is his AI,
// and a greeting a personal call was placed with is not said. Records made on older mains with NO_SELF_INTRO_ENABLED on
// still hold for every other call. These are the stream records' names for the calls it now covers: personal and
// phone-tree calls on the owner's own voice (owner_clone), and those placed with a greeting of their own (explicit).

/** A stream record's call that NO_SELF_INTRO_ENABLED now opens another way. */
export function coveredByNoSelfIntro(name: string): boolean {
  return /^(?:personal|phone_tree)\/(?:owner_clone\/|.*\/explicit$)/.test(name);
}

/**
 * Streams recorded on an older main with NO_SELF_INTRO_ENABLED on: every call it does not cover is exactly as recorded,
 * and every call it covers, in each switch set, opens another way now.
 */
export function sameExceptNoSelfIntro(
  now: Record<string, Record<string, string>>,
  recorded: Record<string, Record<string, string>>,
  label: string,
): void {
  assert.deepEqual(Object.keys(now), Object.keys(recorded), label);
  for (const [switches, hashes] of Object.entries(recorded)) {
    assert.deepEqual(Object.keys(now[switches]), Object.keys(hashes), `${label}: ${switches}`);
    const changed = Object.keys(hashes).filter((name) => now[switches][name] !== hashes[name]);
    assert.deepEqual(changed.filter((name) => !coveredByNoSelfIntro(name)), [], `${label}: ${switches}: only covered calls change`);
    // A Vietnamese call keeps its own opener, so not every covered call changes; the English ones all do.
    const english = Object.keys(hashes).filter((name) => coveredByNoSelfIntro(name) && /\/(?:none|English)(?:\/explicit)?$/.test(name));
    assert.deepEqual(english.filter((name) => !changed.includes(name)), [], `${label}: ${switches}: every English covered call changes`);
  }
}
